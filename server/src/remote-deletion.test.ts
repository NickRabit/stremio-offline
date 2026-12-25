import assert from "node:assert/strict";
import { test } from "node:test";
import type { MediaServerTransport } from "./media-server-security.js";
import { MediaServerError, type MediaServerKind } from "./media-server-types.js";
import { createMediaServerProvider, type MediaServerProvider } from "./media-server-provider.js";
import { insidePlace, placesMeet, remoteFolder, remoteName } from "./remote-deletion.js";

interface Row {
  id: string;
  type: string;
  path?: string;
  parent?: string;
  series?: string;
  sources?: string[];
  canDelete?: boolean;
  virtual?: boolean;
  tmdb?: string;
  name?: string;
}

/** A server made of rows. The folders above an item are what `Ancestors` answers on a real one:
 *  the library keeps its own folder to itself, the rest is listed from the nearest up. */
function server(kind: MediaServerKind, rows: Row[], over: { deleteInfo?: Record<string, string[]>; answers?: Record<string, unknown>; page?: number; total?: (found: number) => number | undefined } = {}): { provider: MediaServerProvider; calls: string[] } {
  const calls: string[] = [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const above = (id: string): Row[] => {
    const parent = byId.get(byId.get(id)?.parent ?? "");
    return parent ? [parent, ...above(parent.id)] : [];
  };
  const raw = (row: Row) => ({
    Id: row.id, Name: row.name ?? row.id, Type: row.type, Path: row.path, ParentId: row.parent, SeriesId: row.series, SeriesName: row.series,
    CanDelete: row.canDelete ?? true, MediaSourceCount: row.sources?.length ?? 1, ProviderIds: row.tmdb ? { Tmdb: row.tmdb } : {},
    MediaSources: (row.sources ?? [row.path]).map((Path, index) => ({ Id: `${row.id}-${index}`, Path })),
    ...(row.virtual ? { LocationType: "Virtual" } : {}),
  });
  const transport = {
    requestJson: async (operation: string, args: Record<string, unknown>) => {
      calls.push(operation);
      if (over.answers && operation in over.answers) {
        const answer = over.answers[operation];
        if (answer instanceof Error) throw answer;
        return answer;
      }
      if (operation === "detail") {
        const row = byId.get(String(args.itemId));
        if (!row) throw new MediaServerError("not-found", "missing", 404);
        return raw(row);
      }
      if (operation === "ancestors") return above(String(args.itemId)).filter((row) => row.type !== "Root").map((row) => ({ Id: row.id, Type: row.type, Path: row.path }));
      if (operation === "places") {
        const wanted = args.rows === "titles" ? ["Movie", "Series"] : args.rows === "episodes" ? ["Episode"] : ["Movie", "Series", "Episode"];
        const found = rows.filter((row) => wanted.includes(row.type) && above(row.id).some((entry) => entry.id === args.parentId));
        const start = Number(args.startIndex);
        return { Items: found.slice(start, start + Math.min(over.page ?? Infinity, Number(args.limit))).map(raw), TotalRecordCount: over.total ? over.total(found.length) : found.length };
      }
      if (operation === "deleteInfo") {
        const paths = over.deleteInfo?.[String(args.itemId)];
        if (!paths) throw new MediaServerError("unavailable", "refused", 400);
        return { Paths: paths };
      }
      throw new Error(`unexpected ${operation}`);
    },
    noteRateLimit: () => undefined,
    close: async () => undefined,
  } as unknown as MediaServerTransport;
  return { provider: createMediaServerProvider(kind, transport), calls };
}

const M = "/media/movies";
const films: Row[] = [
  { id: "root", type: "Root" , path: M },
  { id: "lib", type: "CollectionFolder", parent: undefined, path: "/config/root/Movies" },
  { id: "top", type: "Root", parent: "lib", path: M },
];
const film = (id: string, path: string, parent: string, over: Partial<Row> = {}): Row => ({ id, type: "Movie", path, parent, ...over });
const folder = (id: string, path: string, parent = "top"): Row => ({ id, type: "Folder", path, parent });
const reach = async (provider: MediaServerProvider, id: string) => {
  const found = await provider.deletion!("token", "user", id);
  return { folder: found.folder, versions: found.versions, episodes: found.episodeIds };
};

test("a path is cut and compared whichever system the server runs on", () => {
  assert.equal(remoteName("/media/movies/Alien (1979)/"), "Alien (1979)");
  assert.equal(remoteName("D:\\Films\\Alien (1979)"), "Alien (1979)");
  assert.equal(remoteFolder("D:\\Films\\Alien.mkv"), "D:\\Films");
  assert.equal(insidePlace("/media/movies2/a.mkv", "/media/movies"), false);
  assert.equal(insidePlace("/media/movies/a.mkv", "/media/movies"), true);
  assert.equal(placesMeet("/media/movies/Kids/a.mkv", "/media/movies/Kids"), true);
  assert.equal(placesMeet("/media/movies", "/media/movies/Kids"), true);
  assert.equal(placesMeet("/media/movies/a.mkv", "/media/movies/Kids"), false);
  assert.equal(placesMeet("D:\\Movies\\Alien\\a.mkv", "d:/movies/"), true);
  assert.equal(placesMeet("D:\\Movies2\\a.mkv", "d:/movies"), false);
});

test("Jellyfin: a film alone in its folder takes the whole folder", async () => {
  const { provider } = server("jellyfin", [...films, film("alien", `${M}/Alien (1979)/Alien.mkv`, "top", { sources: [`${M}/Alien (1979)/Alien.mkv`, `${M}/Alien (1979)/Alien 4K.mkv`] })]);
  assert.deepEqual(await reach(provider, "alien"), { folder: `${M}/Alien (1979)`, versions: 2, episodes: [] });
});

test("Jellyfin: a film loose in the library, or beside another film, loses only its file", async () => {
  const { provider } = server("jellyfin", [
    ...films, film("loose", `${M}/Loose.mkv`, "top"), folder("pair", `${M}/Pair`),
    film("one", `${M}/Pair/One.mkv`, "pair"), film("two", `${M}/Pair/Two.mkv`, "pair"),
  ]);
  assert.equal((await reach(provider, "loose")).folder, undefined);
  assert.equal((await reach(provider, "one")).folder, undefined);
});

test("Jellyfin: a film whose folder holds another title further down is refused", async () => {
  const { provider } = server("jellyfin", [
    ...films, folder("trilogy", `${M}/Trilogy`),
    film("one", `${M}/Trilogy/Part One.mkv`, "trilogy"), film("two", `${M}/Trilogy/Part Two/Part Two.mkv`, "trilogy"),
  ]);
  await assert.rejects(provider.deletion!("token", "user", "one"), { code: "delete-shared-folder" });
  assert.equal((await reach(provider, "two")).folder, `${M}/Trilogy/Part Two`);
});

test("Jellyfin: the last film left in a shared folder is announced as the whole folder", async () => {
  const { provider } = server("jellyfin", [...films, folder("pair", `${M}/Pair`), film("two", `${M}/Pair/Two.mkv`, "pair")]);
  assert.equal((await reach(provider, "two")).folder, `${M}/Pair`);
});

test("a film whose place cannot be told is refused", async () => {
  const noPath = server("jellyfin", [...films, { id: "x", type: "Movie", parent: "top" }]);
  await assert.rejects(noPath.provider.deletion!("token", "user", "x"), { code: "delete-unclear" });
  const elsewhere = server("jellyfin", [...films, film("x", "/other/x.mkv", "top")]);
  await assert.rejects(elsewhere.provider.deletion!("token", "user", "x"), { code: "delete-unclear" });
});

test("an item the server does not let go is refused before anything else is read", async () => {
  const { provider, calls } = server("jellyfin", [...films, film("x", `${M}/X.mkv`, "top", { canDelete: false })]);
  await assert.rejects(provider.deletion!("token", "user", "x"), { code: "delete-not-allowed" });
  assert.deepEqual(calls, ["detail"]);
});

test("Emby names the places itself", async () => {
  const rows = [
    ...films, film("alien", `${M}/Alien/Alien.mkv`, "alien-folder"), folder("alien-folder", `${M}/Alien`),
    film("loose", `${M}/Loose.mkv`, "top"), folder("trilogy", `${M}/Trilogy`),
    film("one", `${M}/Trilogy/Part One.mkv`, "trilogy"), film("two", `${M}/Trilogy/Part Two/Part Two.mkv`, "trilogy"),
    folder("versions", `${M}/Heat`), film("heat", `${M}/Heat/Heat 1080p.mkv`, "versions", { tmdb: "949" }), film("heat4k", `${M}/Heat/Heat 4K.mkv`, "versions", { tmdb: "949" }),
  ];
  const { provider } = server("emby", rows, { deleteInfo: {
    alien: [`${M}/Alien`], loose: [`${M}/Loose.mkv`], one: [`${M}/Trilogy`], heat: [`${M}/Heat`],
  } });
  assert.equal((await reach(provider, "alien")).folder, `${M}/Alien`);
  assert.equal((await reach(provider, "loose")).folder, undefined);
  assert.deepEqual(await reach(provider, "heat"), { folder: `${M}/Heat`, versions: 2, episodes: [] });
  assert.deepEqual((await provider.deletion!("token", "user", "heat")).alsoIds, ["heat4k"]);
  await assert.rejects(provider.deletion!("token", "user", "one"), { code: "delete-shared-folder" });
  await assert.rejects(provider.deletion!("token", "user", "two"), { code: "delete-not-allowed" });
});

const S = "/media/shows";
const shows: Row[] = [
  { id: "lib", type: "CollectionFolder" }, { id: "top", type: "Root", parent: "lib", path: S },
  { id: "show", type: "Series", parent: "top", path: `${S}/Show` },
  { id: "s1", type: "Season", parent: "show", series: "show", path: `${S}/Show/Season 1` },
  { id: "e1", type: "Episode", parent: "s1", series: "show", path: `${S}/Show/Season 1/e1.mkv`, sources: ["a", "b"] },
  { id: "e2", type: "Episode", parent: "s1", series: "show", path: `${S}/Show/Season 1/e2/e2.mkv` },
  { id: "missing", type: "Episode", parent: "s1", series: "show", virtual: true },
  { id: "flat", type: "Season", parent: "show", series: "show" },
];

test("a season and a series take their folder with every real episode", async () => {
  const { provider } = server("jellyfin", shows);
  assert.deepEqual(await reach(provider, "s1"), { folder: `${S}/Show/Season 1`, versions: 3, episodes: ["e1", "e2"] });
  assert.deepEqual(await reach(provider, "show"), { folder: `${S}/Show`, versions: 3, episodes: ["e1", "e2"] });
  await assert.rejects(provider.deletion!("token", "user", "flat"), { code: "delete-unclear" });
});

test("a season whose folder holds an episode of another season is refused", async () => {
  const stray: Row[] = [...shows, { id: "s2", type: "Season", parent: "show", series: "show", path: `${S}/Show/Season 2` },
    { id: "stray", type: "Episode", parent: "s2", series: "show", path: `${S}/Show/Season 1/S02E01.mkv` }];
  for (const kind of ["jellyfin", "emby"] as const) {
    const { provider } = server(kind, stray, { deleteInfo: { s1: [`${S}/Show/Season 1`], show: [`${S}/Show`] } });
    await assert.rejects(provider.deletion!("token", "user", "s1"), { code: "delete-shared-folder" });
    assert.deepEqual((await reach(provider, "show")).episodes, ["e1", "e2", "stray"]);
  }
});

test("a season or a series the server does not list whole is refused", async () => {
  const many: Row[] = [...shows.slice(0, 4), ...Array.from({ length: 5 }, (_, at): Row => ({ id: `m${at}`, type: "Episode", parent: "s1", series: "show", path: `${S}/Show/Season 1/m${at}.mkv` }))];
  assert.equal((await reach(server("jellyfin", many, { page: 2 }).provider, "show")).episodes.length, 5, "short pages are read to the end");
  const unclear = async (rows: Row[], over: Parameters<typeof server>[2] = {}) => assert.rejects(server("jellyfin", rows, over).provider.deletion!("token", "user", "show"), { code: "delete-unclear" });
  await unclear(many, { total: (found) => found + 1 });
  await unclear(many, { total: () => undefined });
  await unclear([...many, { id: "nowhere", type: "Episode", parent: "s1", series: "show" }]);
  await unclear(shows.slice(0, 4));
});

test("a film is loose only when its library is right above it", async () => {
  const { provider } = server("jellyfin", [...films, film("loose", `${M}/Loose.mkv`, "top")], { answers: { ancestors: [] } });
  await assert.rejects(provider.deletion!("token", "user", "loose"), { code: "delete-unclear" });
});

test("a library is read past its first page for every folder it is made of", async () => {
  const rows: Row[] = [
    { id: "big", type: "CollectionFolder" }, { id: "one", type: "Root", parent: "big", path: "/media/one" }, { id: "two", type: "Root", parent: "big", path: "/media/shared" },
    ...Array.from({ length: 230 }, (_, at) => film(`f${at}`, `/media/one/${at}.mkv`, "one")), film("last", "/media/shared/last.mkv", "two"),
  ];
  assert.equal(await server("jellyfin", rows).provider.libraryHolds!("token", "user", { remoteId: "big" }, ["/media/shared/x.mkv"]), true);
  assert.equal(await server("jellyfin", rows).provider.libraryHolds!("token", "user", { remoteId: "big" }, ["/media/else/x.mkv"]), false);
});

test("a series put together from two folders is refused", async () => {
  const { provider } = server("jellyfin", [...shows, { id: "e3", type: "Episode", parent: "s1", series: "show", path: "/media/more/Show/e3.mkv" }]);
  await assert.rejects(provider.deletion!("token", "user", "show"), { code: "delete-unclear" });
});

test("an episode loses its file on Jellyfin and its own folder on Emby", async () => {
  assert.equal((await reach(server("jellyfin", shows).provider, "e2")).folder, undefined);
  const emby = server("emby", [...shows.filter((row) => row.id !== "e2"), folder("e2f", `${S}/Show/Season 1/e2`, "s1"), { id: "e2", type: "Episode", parent: "e2f", series: "show", path: `${S}/Show/Season 1/e2/e2.mkv` }],
    { deleteInfo: { e2: [`${S}/Show/Season 1/e2`] } });
  assert.equal((await reach(emby.provider, "e2")).folder, `${S}/Show/Season 1/e2`);
});

test("Emby: films of one title in several folders look like versions, and only the own folder counts", async () => {
  const sources = [`${M}/Heat/Heat.mkv`, `${M}/Heat/Heat 4K.mkv`, `${M}/Other/Heat again.mkv`, `${M}/loose.mkv`];
  const { provider } = server("emby", [...films,
    folder("f", `${M}/Heat`), film("heat", sources[0]!, "f", { sources }), film("heat4k", sources[1]!, "f", { sources }),
    folder("o", `${M}/Other`), film("again", sources[2]!, "o", { sources }), film("loose", sources[3]!, "top", { sources }),
  ], { deleteInfo: { heat: [`${M}/Heat`], loose: [sources[3]!] } });
  const heat = await provider.deletion!("token", "user", "heat");
  assert.deepEqual([heat.folder, heat.versions, heat.files, heat.alsoIds], [`${M}/Heat`, 2, sources.slice(0, 2), ["heat4k"]]);
  const loose = await provider.deletion!("token", "user", "loose");
  assert.deepEqual([loose.folder, loose.versions, loose.files, loose.alsoIds], [undefined, 1, [sources[3]], []]);
});

test("what the account may change comes from its policy", async () => {
  const rights = (kind: "jellyfin" | "emby", policy: Record<string, unknown>) => server(kind, [], { answers: { user: { Id: "user", Policy: policy } } }).provider.changeRights!("token", "user");
  assert.equal((await rights("jellyfin", { EnableContentDeletion: true })).delete, "all");
  assert.equal((await rights("jellyfin", { EnableContentDeletion: false, EnableContentDeletionFromFolders: ["f1"] })).delete, "some");
  assert.deepEqual(await rights("jellyfin", {}), { delete: "none", identify: false, refresh: false });
  assert.deepEqual(await rights("jellyfin", { IsAdministrator: true }), { delete: "none", identify: true, refresh: true });
  assert.deepEqual(await rights("emby", { IsAdministrator: "true" }), { delete: "none", identify: false, refresh: true });
});

test("another library holds the files when its folder and theirs meet", async () => {
  const { provider } = server("jellyfin", [
    ...films, film("loose", `${M}/Loose.mkv`, "top"), folder("f", `${M}/Deep`), film("deep", `${M}/Deep/A/a.mkv`, "f"),
    { id: "kids", type: "CollectionFolder" }, { id: "kids-top", type: "Root", parent: "kids", path: "/media/kids" }, film("kid", "/media/kids/Kid/kid.mkv", "kids-top"),
    { id: "empty", type: "CollectionFolder" },
  ]);
  const holds = (library: string, path: string) => provider.libraryHolds!("token", "user", { remoteId: library }, [path]);
  assert.equal(await holds("lib", `${M}/New/x.mkv`), true);
  assert.equal(await holds("kids", `${M}/New/x.mkv`), false);
  assert.equal(await holds("kids", "/media"), true);
  await assert.rejects(holds("empty", `${M}/x.mkv`), { code: "delete-unclear" });
});

test("a search keeps the ids and the picture of each title and leaves out what cannot be sent back", async () => {
  const found = server("jellyfin", [], { answers: { searchMatches: [
    { Name: "Metropolis", ProviderIds: { Tmdb: "19", Imdb: "tt0017136", "TvdbSlug": null, "bad/key": "1" }, PremiereDate: "1927-02-06T00:00:00.0000000Z", ImageUrl: "https://images.example/p.jpg", Overview: "A city.", SearchProviderName: "TheMovieDb" },
    { Name: "No ids", ProviderIds: {} },
    { ProviderIds: { Tmdb: "1" } },
    { Name: "Local picture", ProviderIds: { Tmdb: "2" }, ProductionYear: 2001, ImageUrl: "file:///etc/passwd" },
  ] } });
  assert.deepEqual(await found.provider.searchMatches!("token", { id: "m1", type: "movie" }, { title: "Metropolis" }), [
    { name: "Metropolis", ids: { Tmdb: "19", Imdb: "tt0017136" }, year: 1927, overview: "A city.", image: "https://images.example/p.jpg", source: "TheMovieDb" },
    { name: "Local picture", ids: { Tmdb: "2" }, year: 2001 },
  ]);
  await assert.rejects(server("jellyfin", [], { answers: { searchMatches: { Items: [] } } }).provider.searchMatches!("token", { id: "m1", type: "movie" }, { title: "x" }), { code: "invalid-response" });
});
