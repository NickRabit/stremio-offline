import assert from "node:assert/strict";
import { test } from "node:test";
import type { MediaServerTransport } from "./media-server-security.js";
import { createMediaServerProvider } from "./media-server-provider.js";
import { MediaServerError, type MediaServerKind } from "./media-server-types.js";
import { folderToLook, isServerPath, localPlace, pairFiles, placeKey, proveFolders, seesPlace, serverPlace, spreadSample, type PlacedFile } from "./remote-places.js";

const file = (path: string, size = path.length * 1000) => ({ path, size });
const here = (relative: string, size: number) => ({ relative, size });
const prove = (...sides: Parameters<typeof proveFolders>) => {
  const folders = proveFolders(...sides);
  assert.notEqual(folders, "unclear");
  return folders as Exclude<typeof folders, "unclear">;
};
const link = (folders: ReturnType<typeof prove>) => ({ libraryId: "lib_0000000a", folders: folders! });

const films = ["Alien (1979)/Alien.mkv", "Heat (1995)/Heat.mkv", "Ronin (1998)/Ronin.mkv", "Loose.mkv"];

test("the same files under two names of one folder link two libraries", () => {
  const folders = prove(films.map((name, index) => file(`/srv/video/${name}`, 100 + index)), films.map((name, index) => here(name, 100 + index)));
  assert.deepEqual(folders, [{ remote: "/srv/video", local: "", seen: "" }]);
  assert.equal(localPlace(link(folders), "/srv/video/Alien (1979)/Alien.mkv"), "Alien (1979)/Alien.mkv");
  assert.equal(localPlace(link(folders), "/srv/videos/Alien (1979)/Alien.mkv"), undefined, "a folder whose name only starts the same");
  assert.equal(serverPlace(link(folders), "Kids/Alien (1979)"), "/srv/video/Kids/Alien (1979)");
});

test("too few, too different or merely named-alike files link nothing", () => {
  const local = films.map((name, index) => here(name, 100 + index));
  const remote = films.map((name, index) => file(`/srv/${name}`, 100 + index));
  assert.equal(proveFolders(remote.slice(0, 2), local), undefined);
  assert.equal(proveFolders(remote.map(({ path }) => file(path, 7)), local), undefined, "other sizes");
  assert.equal(proveFolders(remote.map(({ path }) => ({ path })), local), undefined, "no sizes at all");
  assert.equal(proveFolders([...remote.slice(0, 3), ...["a", "b", "c"].map((name) => file(`/srv/${name}.mkv`))], local), undefined, "half of the library is elsewhere");
});

test("a server that shows only a part of a local library is not taken to see the rest", () => {
  const folders = prove(films.map((name, index) => file(`/data/movies/${name}`, 100 + index)), films.map((name, index) => here(`movies/${name}`, 100 + index)));
  assert.deepEqual(folders, [{ remote: "/data", local: "", seen: "movies" }]);
  assert.equal(seesPlace(link(folders), "movies/Kids"), true);
  assert.equal(seesPlace(link(folders), "other"), false);
  assert.equal(seesPlace(link(folders), ""), false);
});

test("Windows paths and decomposed names are the same places", () => {
  const names = ["Pelíšky/Pelíšky.mkv", "Heat/Heat.mkv", "Ronin/Ronin.mkv"];
  const folders = prove(names.map((name, index) => file(`D:\\Films\\${name.replace("/", "\\").normalize("NFD")}`, 100 + index)), names.map((name, index) => here(name, 100 + index)));
  assert.equal(folders?.[0]?.remote, "D:\\Films");
  assert.equal(localPlace(link(folders), `D:\\Films\\${"Pelíšky".normalize("NFD")}\\x.mkv`), "Pelíšky/x.mkv");
  assert.equal(serverPlace(link(folders), "Heat/Heat.mkv"), "D:\\Films\\Heat\\Heat.mkv");
  assert.equal(folderToLook({ path: "D:\\Films\\Heat\\Heat.mkv", folder: false }), "D:\\Films\\Heat");
});

test("a folder linked inside another one keeps its own name on the server", () => {
  const inner = ["A/a.mkv", "B/b.mkv", "C/c.mkv"];
  const outer = [...inner, "D/d.mkv"];
  const folders = prove(
    [...outer.map((name, index) => file(`/data/films/${name}`, 100 + index)), ...inner.map((name, index) => file(`/documentaries/${name}`, 200 + index))],
    [...outer.map((name, index) => here(`films/${name}`, 100 + index)), ...inner.map((name, index) => here(`docs/${name}`, 200 + index))]);
  assert.deepEqual(folders?.map(({ remote, local }) => [remote, local]), [["/data", ""], ["/documentaries", "docs"]]);
  assert.equal(serverPlace(link(folders), "docs/X/x.mkv"), "/documentaries/X/x.mkv");
  assert.equal(serverPlace(link(folders), "films/X/x.mkv"), "/data/films/X/x.mkv");
});

test("folders beside each other are linked one by one when only one of them has the same name here", () => {
  const some = (folder: string, count: number, from: number, make: typeof file | typeof here) =>
    Array.from({ length: count }, (_, index) => make(`${folder}/T${index}/t${from + index}.mkv`, 1000 + from + index));
  for (const root of ["/data", ""]) for (const [films, docs] of [[20, 4], [20, 10], [10, 20]] as const) {
    const remote = [...some(`${root}/films`, films, 0, file), ...some(`${root}/documentaries`, docs, 500, file)] as PlacedFile[];
    const local = [...some("films", films, 0, here), ...some("docs", docs, 500, here)] as Array<{ relative: string; size: number }>;
    const both = link(prove(remote, local));
    const about = `${root} ${films} ${docs}`;
    assert.equal(localPlace(both, `${root}/documentaries/T1/t501.mkv`), "docs/T1/t501.mkv", about);
    assert.equal(localPlace(both, `${root}/films/T1/t1.mkv`), "films/T1/t1.mkv", about);
    assert.equal(serverPlace(both, "docs/New"), `${root}/documentaries/New`, about);
    assert.equal(serverPlace(both, "films/New"), `${root}/films/New`, about);
    assert.deepEqual(both.folders.map(({ seen }) => seen).sort(), ["docs", "films"], about);
  }
});

test("a folder with copies of the same files is not taken for the one that is meant", () => {
  const some = (folder: string, count: number, from = 0) => Array.from({ length: count }, (_, index) => [`${folder}T${from + index}/t${from + index}.mkv`, 1000 + from + index] as const);
  const there = (...files: Array<readonly [string, number]>) => files.map(([path, size]) => file(path, size));
  const mine = (...files: Array<readonly [string, number]>) => files.map(([path, size]) => here(path, size));

  const backedUp = link(prove(there(...some("/data/films/", 20), ...some("/data/backup/", 6)), mine(...some("films/", 20))));
  assert.equal(serverPlace(backedUp, "films/Kids/T1"), "/data/films/Kids/T1", "the server is asked about the folder of that name");
  assert.notEqual(localPlace(backedUp, "/data/backup/T1/t1.mkv"), "films/T1/t1.mkv", "the backup of a film is not the film");
  const partly = link(prove(there(...some("/x/", 20), ...some("/y/", 6)), mine(...some("", 20))));
  assert.deepEqual([localPlace(partly, "/x/T1/t1.mkv"), localPlace(partly, "/y/T1/t1.mkv"), serverPlace(partly, "Kids")], ["T1/t1.mkv", undefined, "/x/Kids"]);
  assert.equal(proveFolders(there(...some("/x/", 20), ...some("/y/", 18)), mine(...some("", 20))), "unclear", "either may be the folder that is here");

  for (const [first, second] of [["backup/", "films/"], ["films/", "backup/"]] as const) {
    const twice = mine(...some(first, 20), ...some(second, 20));
    assert.equal(localPlace(link(prove(there(...some("/data/films/", 20)), twice)), "/data/films/T1/t1.mkv"), "films/T1/t1.mkv", first);
    assert.equal(proveFolders(there(...some("/media/", 20)), twice), "unclear", first);
  }
  const old = link(prove(there(...some("/media/", 20)), mine(...some("backup/", 15), ...some("films/", 20))));
  assert.equal(localPlace(old, "/media/T1/t1.mkv"), "films/T1/t1.mkv", "an old backup lacks what the server has");
});

test("a server that mounts folders at its very root is linked too", () => {
  const folders = prove(films.map((name, index) => file(`/movies/${name}`, 100 + index)), films.map((name, index) => here(`movies/${name}`, 100 + index)));
  assert.deepEqual(folders, [{ remote: "/", local: "", seen: "movies" }]);
  assert.equal(localPlace(link(folders), "/movies/Loose.mkv"), "movies/Loose.mkv");
  assert.equal(serverPlace(link(folders), "movies/Kids"), "/movies/Kids");
});

test("a library at the root of a Windows disk, and names that differ only in letter case", () => {
  const names = ["A/a.mkv", "B/b.mkv", "C/c.mkv"];
  const folders = prove(names.map((name, index) => file(`D:\\${name.replace("/", "\\")}`, 100 + index)), names.map((name, index) => here(name, 100 + index)));
  assert.equal(folders?.[0]?.remote, "D:");
  assert.equal(serverPlace(link(folders), "A/a.mkv"), "D:\\A\\a.mkv");
  assert.equal(localPlace(link(folders), "D:\\A\\a.mkv"), "A/a.mkv", "the local library is told apart by case");
  assert.equal(folderToLook({ path: "D:\\a.mkv", folder: false }), "D:\\");
  assert.equal(placeKey("D:\\Films\\HEAT.mkv"), placeKey("d:\\films\\Heat.mkv"));
  assert.notEqual(placeKey("/films/HEAT.mkv"), placeKey("/films/Heat.mkv"));
});

test("a sample is read from all over a long list", async () => {
  const read = async (total: number) => {
    const starts: number[] = [];
    await spreadSample(4, 10, async (start) => { starts.push(start); return { rows: [start], total }; });
    return starts;
  };
  assert.deepEqual([await read(5), await read(25), await read(1000)], [[0], [0, 10, 20], [0, 330, 660, 990]]);
});

test("only whole paths of a server may be asked about", () => {
  for (const path of ["/media/a b", "\\\\nas\\films", "C:/films"]) assert.equal(isServerPath(path), true, path);
  for (const path of ["", "films/a", "/a\nb", `/${"a".repeat(5000)}`, 7]) assert.equal(isServerPath(path), false);
});

test("episodes that share a file are told apart by their numbers", () => {
  const episode = (itemId: string, number: string, path: string): PlacedFile => ({ itemId, type: "episode", number, path });
  const pairs = pairFiles(
    [episode("a", "1x1", "/s/one.mkv"), episode("b", "1x2", "/s/one.mkv"), episode("c", "1x3", "/s/three.mkv")],
    [episode("y", "1x2", "/t/one.mkv"), episode("x", "1x1", "/t/one.mkv")],
    (path) => path.replace("/s/", "/t/"));
  assert.deepEqual(pairs.map(({ from, to }) => [from.itemId, to.itemId]), [["a", "x"], ["b", "y"]]);
  const film = (itemId: string, size?: number): PlacedFile => ({ itemId, type: "movie", path: "/t/one.mkv", ...(size === undefined ? {} : { size }) });
  assert.deepEqual([film("n", 7), film("n", 8), film("n")].map((to) => pairFiles([film("o", 7)], [to], (path) => path).length), [1, 0, 1], "another size is another film");
});

/** Answers each request with what `answer` returns and keeps what was asked. */
const provider = (kind: MediaServerKind, answer: (operation: string, args: Record<string, unknown>) => unknown) => {
  const asked: Array<[string, Record<string, unknown>]> = [];
  const requestJson = async (operation: string, args: Record<string, unknown>) => { asked.push([operation, args]); return answer(operation, args); };
  const transport = {
    requestJson,
    requestJsonWithHeaders: async (operation: string, args: Record<string, unknown>) => ({ body: await requestJson(operation, args), headers: new Headers() }),
    noteRateLimit: () => undefined, close: async () => undefined,
  } as unknown as MediaServerTransport;
  return { asked, provider: createMediaServerProvider(kind, transport) };
};
const page = (Items: unknown[]) => ({ Items, TotalRecordCount: Items.length });
const source = (Id: string, Path: string, Size = 5) => ({ Id, Path, Size });

test("Jellyfin: a film gives all its versions, its own file first, and an episode those it shares a file with", async () => {
  const episode = (Id: string, number: number, Path: string) => ({ Id, Name: Id, Type: "Episode", SeriesId: "show", SeasonId: "s1", ParentIndexNumber: 1, IndexNumber: number, Path, MediaSources: [source(Id, Path)] });
  const rows: Record<string, unknown> = {
    film: { Id: "film", Name: "Heat", Type: "Movie", Path: "/m/Heat.mkv", MediaSources: [source("4k", "/m/Heat 4K.mkv"), source("film", "/m/Heat.mkv")] },
    e1: episode("e1", 1, "/s/1-2.mkv"),
  };
  const { provider: jellyfin } = provider("jellyfin", (operation, args) => operation === "detail" ? rows[String(args.itemId)]
    : page([rows.e1, episode("e2", 2, "/s/1-2.mkv"), episode("e3", 3, "/s/3.mkv")]));
  const film = await jellyfin.placement!("token", "user", "film");
  assert.deepEqual(film.files.map(({ path, sourceId, size }) => [path, sourceId, size]), [["/m/Heat.mkv", "film", 5], ["/m/Heat 4K.mkv", "4k", 5]]);
  const shared = await jellyfin.placement!("token", "user", "e1");
  assert.deepEqual(shared.files.map(({ itemId, number, seriesId, seasonId }) => [itemId, number, seriesId, seasonId]), [["e1", "1x1", "show", "s1"], ["e2", "1x2", "show", "s1"]]);
});

test("Jellyfin: a moved series is found by its folder, a renamed episode in its old series first", async () => {
  const at = (Id: string, Path: string) => ({ Id, Type: "Episode", SeriesId: "new", ParentIndexNumber: 1, IndexNumber: 1, Path, MediaSources: [source(Id, Path)] });
  const { provider: jellyfin, asked } = provider("jellyfin", (_operation, args) => {
    if (args.rows === "titles") return page([{ Id: "film", Type: "Movie", Path: "/s/Show B.mkv" }, { Id: "near", Type: "Series", Path: "/s/Show" }, { Id: "new", Type: "Series", Path: "/s/Show B" }]);
    if (args.parentId === "gone") throw new MediaServerError("not-found", "missing", 404);
    return page(args.parentId === "new" ? [at("e1", "/s/Show B/1.mkv"), at("e2", "/s/Show B/2.mkv")] : []);
  });
  const library = { remoteId: "shows" };
  const found = await jellyfin.findPlaced!("token", "user", library, ["/s/Show B/2.mkv"], { type: "episode" });
  assert.deepEqual(found.map(({ itemId }) => itemId), ["e2"]);
  assert.deepEqual(asked.map(([, args]) => args.parentId), ["shows", "new"], "only the series whose folder holds the place is read");
  asked.length = 0;
  assert.equal((await jellyfin.findPlaced!("token", "user", library, ["/s/Show B/1.mkv"], { type: "episode", seriesId: "new" })).length, 1);
  assert.deepEqual(asked.map(([, args]) => args.parentId), ["new"]);
  assert.equal((await jellyfin.findPlaced!("token", "user", library, ["/s/Show B/1.mkv"], { type: "episode", seriesId: "gone" })).length, 1);
});

test("Jellyfin: more places than one request may name are told in several", async () => {
  const { provider: jellyfin, asked } = provider("jellyfin", () => ({}));
  const places = Array.from({ length: 450 }, (_, index) => ({ path: `/s/${index}.mkv`, folder: false }));
  await jellyfin.lookAgain!("token", places, { gone: true });
  assert.deepEqual(asked.map(([, { paths }]) => (paths as string[]).length), [200, 200, 50]);
  assert.deepEqual(asked.flatMap(([, { paths }]) => paths as string[]), places.map(({ path }) => path));
  asked.length = 0;
  await jellyfin.lookAgain!("token", [], { gone: false });
  assert.equal(asked.length, 0);
});

test("Jellyfin: a show listed without its episodes is read by the server again, and found the next time", async () => {
  let read = false;
  const { provider: jellyfin, asked } = provider("jellyfin", (operation, args) => {
    if (operation === "refreshItem") { read = true; return {}; }
    if (args.rows === "titles") return page([{ Id: "new", Type: "Series", Path: "/s/Show B" }]);
    return page(read ? [{ Id: "e1", Type: "Episode", SeriesId: "new", ParentIndexNumber: 1, IndexNumber: 1, Path: "/s/Show B/1.mkv", MediaSources: [source("e1", "/s/Show B/1.mkv")] }] : []);
  });
  const find = (reread = true) => jellyfin.findPlaced!("token", "user", { remoteId: "shows" }, ["/s/Show B/1.mkv"], { type: "episode", reread });
  assert.deepEqual(await find(false), []);
  assert.equal(asked.some(([operation]) => operation === "refreshItem"), false, "a preview changes nothing");
  assert.deepEqual(await find(), []);
  assert.deepEqual(asked.at(-1), ["refreshItem", { itemId: "new" }]);
  assert.equal((await find()).length, 1);
  assert.equal(asked.filter(([operation]) => operation === "refreshItem").length, 1);
});

const plexRow = (ratingKey: string, path: string, guid: string) => ({ ratingKey, type: "movie", title: "Heat", guid, Media: [{ Part: [{ id: Number(ratingKey) * 10, file: path, size: 5 }] }] });
const container = (Metadata: unknown[]) => ({ MediaContainer: { size: Metadata.length, totalSize: Metadata.length, Metadata } });
const GUID = "plex://movie/5d7768244de0ee001fcc7fed";

test("Plex: a moved film is asked for by its catalogue address, then in the whole library", async () => {
  const { provider: plex, asked } = provider("plex", (operation, args) => operation !== "sectionAll" ? {} : container(args.guid ? [plexRow("7", "/m/Kids/Heat.mkv", GUID)] : [plexRow("8", "/m/Other.mkv", "local://8")]));
  const found = await plex.findPlaced!("token", "1", { remoteId: "1" }, ["/m/Kids/Heat.mkv"], { type: "movie", guid: GUID });
  assert.deepEqual(found.map(({ itemId, guid, sourceId }) => [itemId, guid, sourceId]), [["7", GUID, "70"]]);
  assert.equal(asked.length, 1);
  assert.equal((await plex.findPlaced!("token", "1", { remoteId: "1" }, ["/m/Other.mkv"], { type: "movie", guid: "local://3" })).length, 1);
  assert.equal(asked.at(-1)![1].guid, undefined, "an address of no catalogue is not asked for");
});

test("Plex: every episode of a moved file is found, though a page of the library shows only one", async () => {
  const row = (index: number) => ({ ratingKey: String(index), type: "episode", title: `E${index}`, guid: `local://${index}`, parentIndex: 1, index, grandparentRatingKey: "50", Media: [{ Part: [{ id: index, file: "/m/Show/1-2.mkv", size: 5 }] }] });
  const { provider: plex } = provider("plex", (operation, args) => operation === "allLeaves" ? container([row(1), row(2)])
    : operation === "sectionAll" ? { MediaContainer: { size: 1, totalSize: 2, Metadata: [row(args.start === 0 ? 2 : 1)] } } : {});
  const found = await plex.findPlaced!("token", "1", { remoteId: "2" }, ["/m/Show/1-2.mkv"], { type: "episode" });
  assert.deepEqual(found.map(({ number }) => number).sort(), ["1x1", "1x2"]);
});

test("Plex: only the libraries that hold a place are asked to look, at its folder or as a whole", async () => {
  const { provider: plex, asked } = provider("plex", () => ({ MediaContainer: { size: 3, Directory: [
    { key: "1", type: "movie", title: "Films", uuid: "a", Location: [{ id: 1, path: "/m/films" }] },
    { key: "2", type: "movie", title: "Films 2", uuid: "b", Location: [{ id: 2, path: "/m/films2" }] },
  ] } }));
  const looked = () => asked.splice(0).filter(([operation]) => operation === "lookAgain").map(([, args]) => args);
  await plex.lookAgain!("token", [{ path: "/m/films/Heat/Heat.mkv", folder: false }, { path: "/m/films/Heat/Heat 4K.mkv", folder: false }, { path: "/m/films/Ronin", folder: true }], { gone: false });
  assert.deepEqual(looked(), [{ key: "1", path: "/m/films/Heat" }, { key: "1", path: "/m/films/Ronin" }]);
  await plex.lookAgain!("token", [{ path: "/m/films/Heat", folder: true }], { gone: true, whole: true });
  assert.deepEqual(looked(), [{ key: "1" }]);
});
