import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createPlexProvider } from "./plex-provider.js";
import type { MediaServerTransport } from "./media-server-security.js";
import { MediaServerError } from "./media-server-types.js";
import type { PlexOperationArgs } from "./plex-vocabulary.js";

const fixture = async (name: string): Promise<Record<string, any>> =>
  JSON.parse(await readFile(new URL(`./test-fixtures/plex/${name}.json`, import.meta.url), "utf8")) as Record<string, any>;

const films = { remoteId: "1", uuid: "c07adaeb-12cf-4fa0-9127-576cd6a378f2" };
const shows = { remoteId: "2", uuid: "747db8b9-7370-4dfa-a86d-fde13d67cf7a" };

interface Call {
  operation: keyof PlexOperationArgs;
  args: any;
  token?: string;
  signal?: AbortSignal;
}

type Reply = unknown | { body: unknown; headers?: Headers | Record<string, string> };

function transport(handler: (call: Call) => Reply): {
  calls: Call[];
  provider: ReturnType<typeof createPlexProvider>;
} {
  const calls: Call[] = [];
  const value: MediaServerTransport<PlexOperationArgs> = {
    requestJson: async (operation, args, token) => {
      const reply = handler({ operation, args: structuredClone(args), ...(token === undefined ? {} : { token }) });
      return isEnvelope(reply) ? reply.body : reply;
    },
    requestJsonWithHeaders: async (operation, args, token, signal) => {
      const call = { operation, args: structuredClone(args), ...(token === undefined ? {} : { token }), ...(signal === undefined ? {} : { signal }) };
      calls.push(call);
      const reply = await handler(call);
      if (isEnvelope(reply)) {
        return { body: reply.body, headers: reply.headers instanceof Headers ? reply.headers : new Headers(reply.headers) };
      }
      return { body: reply, headers: new Headers() };
    },
    requestOriginal: async () => { throw new Error("unused original transport"); },
    requestArtwork: async () => { throw new Error("unused artwork transport"); },
    requestAsset: async () => { throw new Error("unused asset transport"); },
    noteRateLimit: () => undefined,
    close: async () => undefined,
  };
  return { calls, provider: createPlexProvider(value) };
}

const isEnvelope = (value: Reply): value is { body: unknown; headers?: Headers | Record<string, string> } =>
  typeof value === "object" && value !== null && Object.hasOwn(value, "body");

const emptyPage = (section: { remoteId: string; uuid: string }, type = 2) => ({
  MediaContainer: {
    size: 0,
    totalSize: 0,
    offset: 0,
    librarySectionID: Number(section.remoteId),
    librarySectionUUID: section.uuid,
    // A real Plex Media Server leaves Metadata out entirely when a page is empty.
  },
});

const showDetail = (section = shows) => ({
  MediaContainer: {
    size: 1,
    librarySectionID: Number(section.remoteId),
    librarySectionUUID: section.uuid,
    Metadata: [{
      ratingKey: "3",
      type: "show",
      title: "Test Show",
      librarySectionID: Number(section.remoteId),
    }],
  },
});

const plexTransport = async (): Promise<{
  calls: Call[];
  provider: ReturnType<typeof createPlexProvider>;
  filmsData: Record<string, any>;
  movieDetail: Record<string, any>;
  childrenData: Record<string, any>;
  leavesData: Record<string, any>;
  episodesData: Record<string, any>;
  sectionsData: Record<string, any>;
  showData: Record<string, any>;
}> => {
  const filmsData = await fixture("films-all");
  const movieDetail = await fixture("movie-detail");
  const childrenData = await fixture("show-children");
  const leavesData = await fixture("show-allleaves");
  const episodesData = await fixture("shows-episodes");
  const sectionsData = await fixture("sections");
  const showData = showDetail();
  const made = transport(({ operation, args }) => {
    if (operation === "sections") return structuredClone(sectionsData);
    if (operation === "metadata") {
      if (args.ratingKey === "2") return structuredClone(movieDetail);
      if (args.ratingKey === "3") return structuredClone(showData);
      const row = filmsData.MediaContainer.Metadata.find((item: Record<string, unknown>) => item.ratingKey === args.ratingKey);
      return {
        MediaContainer: {
          ...filmsData.MediaContainer,
          Metadata: row ? [row] : [],
        },
      };
    }
    if (operation === "children") {
      return {
        body: structuredClone(childrenData),
        headers: { "x-plex-container-total-size": "1" },
      };
    }
    if (operation === "allLeaves") return structuredClone(leavesData);
    if (operation === "sectionAll") {
      if (args.type === 1) return structuredClone(filmsData);
      if (args.type === 4) return structuredClone(episodesData);
      return emptyPage(films);
    }
    throw new Error(`unexpected Plex operation ${operation}`);
  });
  return {
    ...made,
    filmsData,
    movieDetail,
    childrenData,
    leavesData,
    episodesData,
    sectionsData,
    showData,
  };
};

test("Plex maps film, season and episode fixtures without exposing paths", async () => {
  const made = await plexTransport();
  await made.provider.listLibraries("token", "account");
  const filmsPage = await made.provider.pageDirectory("token", "account", { kind: "library", id: "1" }, films, {
    mode: "titles",
    limit: 20,
    sort: "name",
    order: "asc",
  });
  assert.deepEqual(filmsPage.items.map((item) => item.id), ["1", "2"]);
  assert.equal(filmsPage.total, 2);
  assert.equal(filmsPage.items[1]!.durationTicks, 120_230_000);
  assert.deepEqual(filmsPage.items[1]!.providerIds, { imdb: "tt0000002", tmdb: "2002" });
  assert.equal(filmsPage.items[1]!.primaryImageTag, "1796682614");
  assert.equal(filmsPage.items[1]!.backdropImageTag, "1796682614");
  assert.equal(filmsPage.items[1]!.plexGuid, "tv.plex.agents.none://2");
  assert.equal(JSON.stringify(filmsPage).includes("/data/"), false);
  assert.equal(JSON.stringify(filmsPage).includes("/library/"), false);

  await made.provider.detail("token", "account", "3");
  const children = await made.provider.pageDirectory("token", "account", { kind: "item", id: "3" }, shows, {
    mode: "titles",
    limit: 20,
  });
  assert.deepEqual(children.items[0], {
    id: "4",
    name: "Season 1",
    seriesName: "Test Show",
    type: "season",
    parentId: "3",
    season: 1,
    providerIds: {},
    hasPrimaryImage: false,
    hasBackdropImage: false,
    childCount: 2,
  });
  const leaves = await made.provider.pageDirectory("token", "account", { kind: "item", id: "3" }, shows, {
    mode: "titles",
    type: "episode",
    limit: 20,
  });
  assert.deepEqual(leaves.items.map((item) => ({
    id: item.id,
    seriesId: item.seriesId,
    seriesName: item.seriesName,
    parentId: item.parentId,
    season: item.season,
    episode: item.episode,
    primaryImageTag: item.primaryImageTag,
    thumbImageTag: item.thumbImageTag,
  })), [
    {
      id: "5", seriesId: "3", seriesName: "Test Show", parentId: "4", season: 1, episode: 1,
      primaryImageTag: "1796682614", thumbImageTag: "1796682614",
    },
    {
      id: "6", seriesId: "3", seriesName: "Test Show", parentId: "4", season: 1, episode: 2,
      primaryImageTag: "1796682614", thumbImageTag: "1796682614",
    },
  ]);
});

test("Plex omits artwork outside its own verified metadata path", async () => {
  const made = await plexTransport();
  made.filmsData.MediaContainer.Metadata[1].thumb = "https://image.tmdb.org/t/p/original/poster.jpg";
  made.filmsData.MediaContainer.Metadata[1].art = "/:/resources/movie-fanart.jpg";
  const page = await made.provider.pageDirectory("token", "account", { kind: "library", id: "1" }, films, {
    mode: "titles",
    limit: 20,
  });
  assert.equal(page.items[1]!.hasPrimaryImage, false);
  assert.equal(page.items[1]!.hasBackdropImage, false);
  assert.equal(page.items[1]!.primaryImageTag, undefined);
  assert.equal(JSON.stringify(page).includes("image.tmdb.org"), false);
});

test("Plex refuses a foreign page, a UUID mismatch and foreign parent rows", async () => {
  const foreign = await plexTransport();
  foreign.filmsData.MediaContainer.librarySectionID = 9;
  await assert.rejects(
    foreign.provider.pageDirectory("token", "account", { kind: "library", id: "1" }, films, { mode: "titles" }),
    { code: "not-found", message: "That item is not in this library." },
  );

  const uuidMismatch = await plexTransport();
  uuidMismatch.filmsData.MediaContainer.librarySectionUUID = "00000000-0000-4000-8000-000000000000";
  await assert.rejects(
    uuidMismatch.provider.pageDirectory("token", "account", { kind: "library", id: "1" }, films, { mode: "titles" }),
    { code: "not-found" },
  );

  const parent = await plexTransport();
  parent.childrenData.MediaContainer.Metadata[0].parentRatingKey = "9";
  await parent.provider.detail("token", "account", "3");
  const page = await parent.provider.pageDirectory("token", "account", { kind: "item", id: "3" }, shows, {
    mode: "titles",
  });
  assert.deepEqual(page.items, []);
});

test("Plex shuffle drops an episode whose show is in another section", async () => {
  const made = await plexTransport();
  await made.provider.listLibraries("token", "account");
  made.showData.MediaContainer.Metadata[0].librarySectionID = 9;
  made.episodesData.MediaContainer.Metadata = made.episodesData.MediaContainer.Metadata.slice(0, 1);
  made.episodesData.MediaContainer.totalSize = 1;
  made.episodesData.MediaContainer.size = 1;
  const page = await made.provider.pageItems("token", "account", { kind: "library", id: "2" }, shows, {
    limit: 10,
    includeItemTypes: "Movie,Episode,MusicVideo",
  });
  assert.deepEqual(page.items, []);
  assert.equal(made.calls.some((call) => call.operation === "metadata" && call.args.ratingKey === "3"), true);
});

test("Plex versions omit split media, map single parts and index external subtitles by position", async () => {
  const made = await plexTransport();
  assert.deepEqual(await made.provider.versions("token", "account", "1"), []);
  const detail = made.movieDetail.MediaContainer.Metadata[0];
  detail.Media[0].Part[0].Stream.push({
    id: 99,
    streamType: 3,
    codec: "srt",
    key: "/library/streams/99",
    languageCode: "ces",
    title: "Czech external",
  });
  const versions = await made.provider.versions("token", "account", "2");
  assert.equal(versions.length, 1);
  assert.deepEqual(versions[0], {
    id: "3",
    container: "mkv",
    size: 335288,
    bitrate: 223000,
    videoWidth: 320,
    videoHeight: 240,
    videoCodec: "h264",
    audioLanguages: ["en"],
    externalSubtitles: [
      { index: 0, language: "en", title: "English (SRT External)" },
      { index: 1, language: "cs", title: "Czech external" },
    ],
  });
  assert.equal(await made.provider.subtitlePath!("token", "account", "2", "3", 0), "/library/streams/5");
  assert.equal(await made.provider.subtitlePath!("token", "account", "2", "3", 1), "/library/streams/99");
});

test("Plex originalPath returns one validated part path and its version stamp", async () => {
  const cases: Array<[label: string, key: string, code: string]> = [
    ["good", "/library/parts/3/1796682542/file.mkv", ""],
    ["wrong id", "/library/parts/4/1796682542/file.mkv", "not-found"],
    ["dot segment", "/library/parts/3/1796682542/../file.mkv", "not-found"],
    ["encoded slash", "/library/parts/3/1796682542/file%2Fmkv", "not-found"],
    ["query", "/library/parts/3/1796682542/file.mkv?download=1", "not-found"],
    ["non-digit stamp", "/library/parts/3/not-a-stamp/file.mkv", "not-found"],
  ];
  for (const [label, key, code] of cases) {
    const made = await plexTransport();
    made.movieDetail.MediaContainer.Metadata[0].Media[0].Part[0].key = key;
    const result = made.provider.originalPath!("token", "account", "2", "3");
    if (code === "") assert.deepEqual(await result, { path: key, stamp: "1796682542:335288" }, label);
    else await assert.rejects(result, { code }, label);
  }
  const made = await plexTransport();
  delete made.movieDetail.MediaContainer.Metadata[0].Media[0].Part[0].size;
  assert.deepEqual(await made.provider.originalPath!("token", "account", "2", "3"), {
    path: "/library/parts/3/1796682542/file.mkv",
    stamp: "1796682542:?",
  });
});

test("Plex paging sends starts and sizes, uses totalSize or its response header, and binds cursors", async () => {
  const data = await fixture("films-all");
  data.MediaContainer.Metadata = data.MediaContainer.Metadata.slice(0, 1);
  data.MediaContainer.size = 1;
  delete data.MediaContainer.totalSize;
  const made = transport(() => ({ body: data, headers: { "x-plex-container-total-size": "2" } }));
  const page = await made.provider.pageDirectory("token", "account", { kind: "library", id: "1" }, films, {
    mode: "titles",
    type: "movie",
    limit: 1,
  });
  assert.equal(page.total, 2);
  assert.ok(page.cursor);
  const call = made.calls.at(-1)!;
  assert.equal(call.operation, "sectionAll");
  assert.equal(call.args.start, 0);
  assert.equal(call.args.size, 1);
  await assert.rejects(
    made.provider.pageDirectory("token", "account", { kind: "item", id: "1" }, films, {
      mode: "titles",
      type: "movie",
      limit: 1,
      cursor: page.cursor,
    }),
    { code: "invalid-input" },
  );
});

test("Plex matching narrows by GUID, title or a reusable bounded index and verifies every candidate", async () => {
  const filmsData = await fixture("films-all");
  const movieDetail = await fixture("movie-detail");
  const row1 = filmsData.MediaContainer.Metadata[0];
  const row2 = filmsData.MediaContainer.Metadata[1];
  const made = transport(({ operation, args }) => {
    if (operation === "sectionAll") {
      if (args.guid !== undefined) {
        if (!String(args.guid).startsWith("imdb://")) {
          return {
            MediaContainer: {
              ...filmsData.MediaContainer,
              size: 0,
              totalSize: 0,
              Metadata: [],
            },
          };
        }
        return {
          MediaContainer: {
            ...filmsData.MediaContainer,
            size: 2,
            totalSize: 2,
            Metadata: [row1, row2],
          },
        };
      }
      if (args.title !== undefined) {
        return {
          MediaContainer: {
            ...filmsData.MediaContainer,
            size: 1,
            totalSize: 1,
            Metadata: [row2],
          },
        };
      }
      return structuredClone(filmsData);
    }
    if (operation === "metadata") {
      if (args.ratingKey === "2") return structuredClone(movieDetail);
      return {
        MediaContainer: {
          ...filmsData.MediaContainer,
          size: 1,
          totalSize: 1,
          Metadata: [row1],
        },
      };
    }
    throw new Error(`unexpected ${operation}`);
  });
  const provider = made.provider;

  const byGuid = await provider.findByProviderIds(
    "token", "account", { kind: "library", id: "1" }, films, { imdb: "tt0000002" }, "movie",
  );
  assert.deepEqual(byGuid.map((item) => item.id), ["2"]);
  assert.equal(made.calls.some((call) => call.args.guid === "imdb://tt0000002"), true);

  const byTitle = await provider.findByProviderIds(
    "token", "account", { kind: "library", id: "1" }, films, { tmdb: "2002" }, "movie", "Test Movie One",
  );
  assert.deepEqual(byTitle.map((item) => item.id), ["2"]);
  assert.equal(made.calls.some((call) => call.args.title === "Test Movie One"), true);

  const byIndex = await provider.findByProviderIds(
    "token", "account", { kind: "library", id: "1" }, films, { tmdb: "2002" }, "movie",
  );
  assert.deepEqual(byIndex.map((item) => item.id), ["2"]);
  const indexCalls = made.calls.filter((call) => call.operation === "sectionAll" && call.args.guid === undefined && call.args.title === undefined).length;
  assert.equal(indexCalls, 1);
  const guidCalls = () => made.calls.filter((call) => call.operation === "sectionAll" && call.args.guid !== undefined).length;
  const guidsBefore = guidCalls();
  await provider.findByProviderIds("token", "account", { kind: "library", id: "1" }, films, { tmdb: "2002" }, "movie");
  assert.equal(
    made.calls.filter((call) => call.operation === "sectionAll" && call.args.guid === undefined && call.args.title === undefined).length,
    indexCalls,
  );
  // The warm index answers on its own: neither a hit nor a miss pages a guid query again.
  const warmHit = await provider.findByProviderIds("token", "account", { kind: "library", id: "1" }, films, { imdb: "tt0000002" }, "movie");
  assert.deepEqual(warmHit.map((item) => item.id), ["2"]);
  assert.deepEqual(
    await provider.findByProviderIds("token", "account", { kind: "library", id: "1" }, films, { imdb: "tt9999999" }, "movie"),
    [],
  );
  assert.equal(guidCalls(), guidsBefore);
});

test("Plex matching gives no answer for an index over its row cap", async () => {
  const data = await fixture("films-all");
  data.MediaContainer.totalSize = 20_001;
  data.MediaContainer.Metadata = data.MediaContainer.Metadata.slice(0, 1);
  const made = transport(({ operation, args }) => {
    if (operation === "sectionAll") {
      if (args.guid !== undefined) {
        return {
          MediaContainer: {
            ...data.MediaContainer,
            size: 0,
            totalSize: 0,
            Metadata: [],
          },
        };
      }
      return data;
    }
    throw new MediaServerError("not-found", "unexpected metadata");
  });
  assert.deepEqual(
    await made.provider.findByProviderIds("token", "account", { kind: "library", id: "1" }, films, { imdb: "tt0000002" }, "movie"),
    [],
  );
  assert.deepEqual(
    await made.provider.findByProviderIds("token", "account", { kind: "library", id: "1" }, films, { imdb: "tt0000002" }, "movie"),
    [],
  );
  assert.equal(
    made.calls.filter((call) => call.operation === "sectionAll" && call.args.guid === undefined && call.args.title === undefined).length,
    1,
  );
});

test("Plex keeps the order it was asked for and merges two listings by the same key", async () => {
  const row = (ratingKey: string, type: "movie" | "show", title: string, addedAt: number) =>
    ({ ratingKey, key: `/library/metadata/${ratingKey}`, type, title, addedAt, librarySectionID: 1, librarySectionUUID: films.uuid });
  const listing = (rows: unknown[]) => ({
    MediaContainer: { size: rows.length, totalSize: rows.length, offset: 0, librarySectionID: 1, librarySectionUUID: films.uuid, Metadata: rows },
  });
  const newestFirst = transport(() => listing([row("30", "movie", "Zulu", 3000), row("20", "movie", "Mike", 2000), row("10", "movie", "Alpha", 1000)]));
  const added = await newestFirst.provider.pageDirectory("token", "account", { kind: "library", id: "1" }, films, {
    mode: "titles", type: "movie", sort: "added", order: "desc", limit: 20,
  });
  assert.equal(newestFirst.calls[0]!.args.sort, "addedAt:desc");
  assert.deepEqual(added.items.map((item) => item.name), ["Zulu", "Mike", "Alpha"]);

  const descending = transport(() => listing([row("30", "movie", "Zulu", 1), row("10", "movie", "Alpha", 1)]));
  const names = await descending.provider.pageDirectory("token", "account", { kind: "library", id: "1" }, films, {
    mode: "titles", type: "movie", sort: "name", order: "desc", limit: 20,
  });
  assert.equal(descending.calls[0]!.args.sort, "titleSort:desc");
  assert.deepEqual(names.items.map((item) => item.name), ["Zulu", "Alpha"]);

  const mixed = transport((call) => listing(call.args.type === 1
    ? [row("31", "movie", "Bravo", 3000), row("11", "movie", "Echo", 1000)]
    : [row("21", "show", "Delta", 2000)]));
  const merged = await mixed.provider.pageDirectory("token", "account", { kind: "library", id: "1" }, films, {
    mode: "titles", sort: "added", order: "desc", limit: 20,
  });
  assert.deepEqual(mixed.calls.map((call) => call.args.sort), ["addedAt:desc", "addedAt:desc"]);
  assert.deepEqual(merged.items.map((item) => item.name), ["Bravo", "Delta", "Echo"]);
});

test("a Plex search across films and shows pages past the first page", async () => {
  const hits = Array.from({ length: 25 }, (_, index) => ({
    ratingKey: String(100 + index), key: `/library/metadata/${100 + index}`, type: "movie",
    title: `Film ${String(index).padStart(2, "0")}`, librarySectionID: 1, librarySectionUUID: films.uuid,
  }));
  const made = transport((call) => {
    const all = call.args.type === 1 ? hits : [];
    const rows = all.slice(call.args.start, call.args.start + call.args.size);
    return {
      MediaContainer: {
        size: rows.length, totalSize: all.length, offset: call.args.start,
        librarySectionID: 1, librarySectionUUID: films.uuid, ...(rows.length === 0 ? {} : { Metadata: rows }),
      },
    };
  });
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await made.provider.pageDirectory("token", "account", { kind: "library", id: "1" }, films, {
      mode: "titles", limit: 20, search: "Film", searchTypes: "all", ...(cursor === undefined ? {} : { cursor }),
    });
    seen.push(...page.items.map((item) => item.name));
    cursor = page.cursor;
  } while (cursor !== undefined);
  assert.equal(seen.length, 25);
  assert.equal(new Set(seen).size, 25);
});

const showRows = (rows: Array<Record<string, unknown>>, total = rows.length, offset = 0) => ({
  MediaContainer: {
    size: rows.length,
    totalSize: total,
    offset,
    librarySectionID: Number(shows.remoteId),
    librarySectionUUID: shows.uuid,
    Metadata: rows,
  },
});
const episodeRow = (ratingKey: string, show: string, season: string, seasonNumber: number, episode: number) => ({
  ratingKey, type: "episode", title: `E${episode}`, grandparentRatingKey: show, grandparentTitle: `Show ${show}`,
  parentRatingKey: season, parentIndex: seasonNumber, index: episode, librarySectionID: Number(shows.remoteId),
});
const seasonRow = (ratingKey: string, show: string, seasonNumber: number) => ({
  ratingKey, type: "season", title: `Season ${seasonNumber}`, parentRatingKey: show, index: seasonNumber,
  librarySectionID: Number(shows.remoteId),
});
const showRow = (ratingKey: string) => ({ ratingKey, type: "show", title: `Show ${ratingKey}`, librarySectionID: Number(shows.remoteId) });

test("Plex play-random under a show or season reads only that parent's episodes", async () => {
  const made = transport(({ operation, args }) => {
    if (operation === "metadata") {
      if (args.ratingKey === "3") return showRows([showRow("3")]);
      if (args.ratingKey === "31") return showRows([seasonRow("31", "3", 1)]);
    }
    if (operation === "allLeaves" && args.ratingKey === "3") {
      return showRows([episodeRow("301", "3", "31", 1, 1), episodeRow("302", "3", "31", 1, 2)]);
    }
    if (operation === "children" && args.ratingKey === "31") return showRows([episodeRow("301", "3", "31", 1, 1)]);
    // The section-wide listing holds another show too; an item target must never read it.
    if (operation === "sectionAll") return showRows([episodeRow("301", "3", "31", 1, 1), episodeRow("801", "8", "81", 1, 1)]);
    throw new MediaServerError("not-found", "unexpected request");
  });
  const options = { limit: 10, includeItemTypes: "Movie,Episode,MusicVideo" } as const;
  const show = await made.provider.pageItems("token", "account", { kind: "item", id: "3" }, shows, options);
  assert.deepEqual(show.items.map((item) => item.id), ["301", "302"]);
  const season = await made.provider.pageItems("token", "account", { kind: "item", id: "31" }, shows, options);
  assert.deepEqual(season.items.map((item) => item.id), ["301"]);
  assert.equal(made.calls.some((call) => call.operation === "sectionAll"), false);
});

test("Plex pages one season of a show even when it starts past the show's first page of episodes", async () => {
  const made = transport(({ operation, args }) => {
    if (operation === "metadata" && args.ratingKey === "3") return showRows([showRow("3")]);
    if (operation === "children" && args.ratingKey === "3") {
      return showRows([seasonRow("31", "3", 1), seasonRow("32", "3", 2)]);
    }
    if (operation === "children" && args.ratingKey === "32") {
      return showRows([episodeRow("501", "3", "32", 2, 1)], 1, args.start);
    }
    // The whole show's episodes: season 2 begins beyond the first page of 200.
    if (operation === "allLeaves") {
      return showRows(Array.from({ length: args.size }, (_, index) => episodeRow(String(1000 + index), "3", "31", 1, index + 1)), 201, args.start);
    }
    throw new MediaServerError("not-found", "unexpected request");
  });
  await made.provider.detail("token", "account", "3");
  const page = await made.provider.pageDirectory("token", "account", { kind: "item", id: "3" }, shows, {
    mode: "titles", type: "episode", season: 2, limit: 200, sort: "name", order: "asc",
  });
  assert.deepEqual(page.items.map((item) => [item.id, item.season, item.episode]), [["501", 2, 1]]);
  assert.equal(page.total, 1);
  assert.equal(made.calls.some((call) => call.operation === "allLeaves"), false);
});

test("Plex catalogue misses arriving together share one scan of the section", async () => {
  const data = await fixture("films-all");
  const made = transport(({ operation, args }) => {
    if (operation === "sectionAll") {
      if (args.guid !== undefined) return { MediaContainer: { ...data.MediaContainer, size: 0, totalSize: 0, Metadata: [] } };
      return structuredClone(data);
    }
    if (operation === "metadata") {
      const row = data.MediaContainer.Metadata.find((item: Record<string, unknown>) => item.ratingKey === args.ratingKey);
      return { MediaContainer: { ...data.MediaContainer, size: row ? 1 : 0, Metadata: row ? [row] : [] } };
    }
    throw new MediaServerError("not-found", "unexpected request");
  });
  const target = { kind: "library", id: "1" } as const;
  await Promise.all([
    made.provider.findByProviderIds("token", "account", target, films, { imdb: "tt9999991" }, "movie"),
    made.provider.findByProviderIds("token", "account", target, films, { imdb: "tt9999992" }, "movie"),
  ]);
  assert.equal(made.calls.filter((call) => call.operation === "sectionAll" && call.args.guid === undefined).length, 1);
});

test("a Plex index scan one caller leaves keeps running for the caller still waiting", async () => {
  const data = await fixture("films-all");
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  // The fake honours the scan's own signal, as the real transport does.
  const scan = (signal?: AbortSignal) => new Promise<unknown>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    void gate.then(() => resolve(structuredClone(data)));
  });
  const made = transport(({ operation, args, signal }) => {
    if (operation === "sectionAll") {
      if (args.guid !== undefined) return { MediaContainer: { ...data.MediaContainer, size: 0, totalSize: 0, Metadata: [] } };
      return scan(signal);
    }
    throw new MediaServerError("not-found", "unexpected request");
  });
  const target = { kind: "library", id: "1" } as const;
  const leaving = new AbortController();
  const first = made.provider.findByProviderIds("token", "account", target, films, { imdb: "tt9999991" }, "movie", undefined, leaving.signal);
  const second = made.provider.findByProviderIds("token", "account", target, films, { imdb: "tt9999992" }, "movie");
  await new Promise((resolve) => setImmediate(resolve));
  const scans = made.calls.filter((call) => call.operation === "sectionAll" && call.args.guid === undefined);
  assert.equal(scans.length, 1);
  leaving.abort(new MediaServerError("cancelled", "left"));
  assert.equal(scans[0]!.signal?.aborted, false, "the scan goes on while a caller still waits");
  release();
  await assert.rejects(first, { code: "cancelled" });
  assert.deepEqual(await second, []);
});

test("a Plex index scan stops when the last caller waiting for it leaves", async () => {
  const data = await fixture("films-all");
  const made = transport(({ operation, args, signal }) => {
    if (operation === "sectionAll") {
      if (args.guid !== undefined) return { MediaContainer: { ...data.MediaContainer, size: 0, totalSize: 0, Metadata: [] } };
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    }
    throw new MediaServerError("not-found", "unexpected request");
  });
  const target = { kind: "library", id: "1" } as const;
  const one = new AbortController();
  const two = new AbortController();
  const first = made.provider.findByProviderIds("token", "account", target, films, { imdb: "tt9999991" }, "movie", undefined, one.signal);
  const second = made.provider.findByProviderIds("token", "account", target, films, { imdb: "tt9999992" }, "movie", undefined, two.signal);
  await new Promise((resolve) => setImmediate(resolve));
  const scan = made.calls.find((call) => call.operation === "sectionAll" && call.args.guid === undefined)!;
  one.abort(new MediaServerError("cancelled", "left"));
  assert.equal(scan.signal?.aborted, false);
  two.abort(new MediaServerError("cancelled", "left"));
  assert.equal(scan.signal?.aborted, true, "nobody waits, so the scan is cancelled");
  await assert.rejects(first, { code: "cancelled" });
  await assert.rejects(second, { code: "cancelled" });
  // The next miss starts a fresh scan instead of joining the cancelled one.
  const three = new AbortController();
  const third = made.provider.findByProviderIds("token", "account", target, films, { imdb: "tt9999993" }, "movie", undefined, three.signal);
  await new Promise((resolve) => setImmediate(resolve));
  three.abort(new MediaServerError("cancelled", "left"));
  await assert.rejects(third, { code: "cancelled" });
  assert.equal(made.calls.filter((call) => call.operation === "sectionAll" && call.args.guid === undefined).length, 2);
});

test("Plex names the titles a section holds from one shared index, without reading any of them", async () => {
  const data = await fixture("films-all");
  const made = transport(({ operation }) => {
    if (operation === "sectionAll") return structuredClone(data);
    throw new MediaServerError("not-found", `unexpected ${operation}`);
  });
  const wanted = [{ tmdb: "2002" }, { tmdb: "777", imdb: "tt0000002" }, { tmdb: "999" }];
  assert.deepEqual(await made.provider.heldTitles!("token", "account", films, "movie", wanted), ["2002", "777"]);
  assert.deepEqual(await made.provider.heldTitles!("token", "account", films, "movie", [{ tmdb: "999" }]), []);
  assert.deepEqual(await made.provider.heldTitles!("token", "account", films, "movie", []), []);
  assert.deepEqual(made.calls.map((call) => call.operation), ["sectionAll"]);
});

/** A film section of `count` titles whose TMDB ids are their rating keys. */
const bigSection = (count: () => number, before?: (start: number, signal?: AbortSignal) => unknown) => transport(async ({ operation, args, signal }) => {
  if (operation !== "sectionAll") throw new MediaServerError("not-found", `unexpected ${operation}`);
  await before?.(args.start, signal);
  const total = count();
  const rows = Array.from({ length: Math.max(0, Math.min(args.size, total - args.start)) }, (_, offset) => {
    const id = args.start + offset + 1;
    return { ratingKey: String(id), type: "movie", title: `Film ${id}`, librarySectionID: 1, Guid: [{ id: `tmdb://${id}` }] };
  });
  return { MediaContainer: { size: rows.length, totalSize: total, offset: args.start, librarySectionID: 1, librarySectionUUID: films.uuid, Metadata: rows } };
});
const starts = (made: ReturnType<typeof transport>) => made.calls.map((call) => call.args.start);

test("a Plex index scan nobody waits for stops, and the next one goes on from its page", async () => {
  const leaving = new AbortController();
  const made = bigSection(() => 700, (start, signal) => start === 400 && !leaving.signal.aborted
    ? new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      setImmediate(() => leaving.abort(new MediaServerError("cancelled", "left")));
    })
    : undefined);
  await assert.rejects(made.provider.heldTitles!("token", "account", films, "movie", [{ tmdb: "1" }], leaving.signal), { code: "cancelled" });
  assert.equal(made.calls.at(-1)!.signal?.aborted, true, "nothing goes on in the background");
  assert.deepEqual(starts(made), [0, 200, 400]);
  assert.deepEqual(await made.provider.heldTitles!("token", "account", films, "movie", [{ tmdb: "1" }, { tmdb: "700" }, { tmdb: "701" }]), ["1", "700"]);
  assert.deepEqual(starts(made), [0, 200, 400, 400, 600]);
});

test("a page of a Plex section that keeps failing costs one request each time", async () => {
  let broken = true;
  const made = bigSection(() => 500, (start) => {
    if (start === 200 && broken) throw new MediaServerError("unavailable", "down");
  });
  const ask = () => made.provider.heldTitles!("token", "account", films, "movie", [{ tmdb: "500" }]);
  await assert.rejects(ask(), { code: "unavailable" });
  await assert.rejects(ask(), { code: "unavailable" });
  assert.deepEqual(starts(made), [0, 200, 200]);
  broken = false;
  assert.deepEqual(await ask(), ["500"]);
  assert.deepEqual(starts(made), [0, 200, 200, 200, 400]);
});

test("an interrupted Plex scan is resumed while it makes progress, for an hour at most", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let failAt = 200;
  const made = bigSection(() => 2_000, (start) => {
    if (start === failAt) throw new MediaServerError("unavailable", "down");
  });
  const ask = () => made.provider.heldTitles!("token", "account", films, "movie", [{ tmdb: "2000" }]);
  // One page every nine minutes: long past ten minutes in all, never ten minutes idle.
  for (failAt = 200; failAt <= 1_200; failAt += 200) {
    await assert.rejects(ask(), { code: "unavailable" });
    t.mock.timers.tick(9 * 60_000);
  }
  assert.equal(starts(made).filter((start) => start === 0).length, 1);
  t.mock.timers.tick(7 * 60_000);
  failAt = -1;
  assert.deepEqual(await ask(), ["2000"]);
  assert.equal(starts(made).filter((start) => start === 0).length, 2, "an hour after it began it starts over");
});

test("an interrupted Plex scan starts again when the section changed meanwhile", async () => {
  let total = 500;
  let broken = true;
  const made = bigSection(() => total, (start) => {
    if (start === 200 && broken) throw new MediaServerError("unavailable", "down");
  });
  await assert.rejects(made.provider.heldTitles!("token", "account", films, "movie", [{ tmdb: "500" }]), { code: "unavailable" });
  broken = false;
  total = 400;
  assert.deepEqual(await made.provider.heldTitles!("token", "account", films, "movie", [{ tmdb: "400" }, { tmdb: "500" }]), ["400"]);
  assert.deepEqual(starts(made), [0, 200, 200, 0, 200]);
});

test("a Plex section over the row cap holds nothing and is not asked again", async () => {
  const made = bigSection(() => 20_001);
  assert.deepEqual(await made.provider.heldTitles!("token", "account", films, "movie", [{ tmdb: "1" }]), []);
  assert.deepEqual(await made.provider.heldTitles!("token", "account", films, "movie", [{ tmdb: "1" }]), []);
  assert.deepEqual(starts(made), [0]);
});

test("Plex finds a season the server lists on a short second page", async () => {
  const seasons = [seasonRow("31", "3", 1), seasonRow("32", "3", 2)];
  const made = transport(({ operation, args }) => {
    if (operation === "metadata" && args.ratingKey === "3") return showRows([showRow("3")]);
    // One season per answer, whatever size was asked for.
    if (operation === "children" && args.ratingKey === "3") return showRows(seasons.slice(args.start, args.start + 1), 2, args.start);
    if (operation === "children" && args.ratingKey === "32") return showRows([episodeRow("501", "3", "32", 2, 1)], 1, args.start);
    throw new MediaServerError("not-found", "unexpected request");
  });
  await made.provider.detail("token", "account", "3");
  const page = await made.provider.pageDirectory("token", "account", { kind: "item", id: "3" }, shows, {
    mode: "titles", type: "episode", season: 2, limit: 200, sort: "name", order: "asc",
  });
  assert.deepEqual(page.items.map((item) => item.id), ["501"]);
  assert.deepEqual(made.calls.filter((call) => call.operation === "children" && call.args.ratingKey === "3").map((call) => call.args.start), [0, 1]);
});

const plexServer = (over: { allow?: unknown; episode?: Record<string, unknown>; children?: Array<Record<string, unknown>>; leaves?: Array<Record<string, unknown>>; movie?: Record<string, unknown>; page?: number; held?: Array<Record<string, unknown>> } = {}) => transport(({ operation, args }) => {
  const episode = (id: number) => ({ ratingKey: String(id), guid: `plex://episode/${id}`, type: "episode", title: `E${id}`, Media: [{ id, Part: [{ file: `/media/shows/Show/e${id}.mkv` }] }] });
  switch (operation) {
    case "sectionAll": return { MediaContainer: { Metadata: over.held ?? [] } };
    case "serverInfo": return { MediaContainer: { size: 0, ...("allow" in over ? over.allow === undefined ? {} : { allowMediaDeletion: over.allow } : { allowMediaDeletion: true }) } };
    case "metadata": return { MediaContainer: { Metadata: [args.ratingKey === "9"
      ? { ratingKey: "9", type: "movie", title: "Heat", guid: "plex://movie/9", Media: [
        { id: 1, Part: [{ file: "/media/movies/Heat/a.mkv" }] },
        { id: 2, Part: [{ file: "/media/movies/Heat/b1.mkv" }, { file: "/media/movies/Heat/b2.mkv" }] },
      ], ...over.movie }
      : args.ratingKey === "5" ? { ...episode(5), parentRatingKey: "4", grandparentRatingKey: "3", ...over.episode }
      : { ratingKey: String(args.ratingKey), type: args.ratingKey === "3" ? "show" : "season", title: "Show", ...(args.ratingKey === "3" ? {} : { parentTitle: "Show", parentRatingKey: "3" }), guid: "plex://show/3" }] } };
    case "allLeaves":
    case "children": {
      const all = (operation === "children" ? over.children : undefined) ?? over.leaves ?? [episode(5), episode(6), episode(7)];
      const rows = all.slice(args.start, args.start + (over.page ?? args.size));
      return { MediaContainer: { totalSize: all.length, ...(rows.length ? { Metadata: rows } : {}) } };
    }
    case "sections": return { MediaContainer: { Directory: [{ key: "1", uuid: films.uuid, Location: [{ id: 1, path: "/media/movies" }] }, { key: "2", uuid: shows.uuid }] } };
    default: throw new Error(`unexpected ${operation}`);
  }
});

test("Plex: every version counts, those in several parts too, and no folder goes", async () => {
  const found = await plexServer().provider.deletion!("token", "1", "9");
  assert.equal(found.versions, 2);
  assert.equal(found.folder, undefined);
  assert.deepEqual(found.files, ["/media/movies/Heat/a.mkv", "/media/movies/Heat/b1.mkv", "/media/movies/Heat/b2.mkv"]);
});

test("Plex: a series is read to its last episode, over pages shorter than asked", async () => {
  const { provider, calls } = plexServer({ page: 2 });
  const found = await provider.deletion!("token", "1", "3");
  assert.deepEqual(found.episodeIds, ["5", "6", "7"]);
  assert.equal(found.versions, 3);
  assert.deepEqual(calls.filter((call) => call.operation === "allLeaves").map((call) => call.args.start), [0, 2]);
  assert.equal((await provider.deletion!("token", "1", "4")).item.seriesName, "Show");
});

test("Plex: an episode or a season that shares a file with an episode outside it is refused", async () => {
  const row = (id: number, file: string) => ({ ratingKey: String(id), guid: `plex://episode/${id}`, type: "episode", title: `E${id}`, Media: [{ id, Part: [{ file }] }] });
  const [first, second, third] = [row(5, "/media/shows/Show/e1-e2.mkv"), row(6, "/media/shows/Show/e1-e2.mkv"), row(7, "/media/shows/Show/e3.mkv")];
  const { provider } = plexServer({ episode: first, leaves: [first, second, third], children: [first] });
  await assert.rejects(provider.deletion!("token", "1", "5"), { code: "delete-shared-folder" });
  await assert.rejects(provider.deletion!("token", "1", "4"), { code: "delete-shared-folder" });
  assert.deepEqual((await provider.deletion!("token", "1", "3")).episodeIds, ["5", "6", "7"]);
  const whole = plexServer({ episode: first, leaves: [first, second, third], children: [first, second] }).provider;
  assert.deepEqual((await whole.deletion!("token", "1", "4")).episodeIds, ["5", "6"]);
  assert.deepEqual((await plexServer().provider.deletion!("token", "1", "5")).files, ["/media/shows/Show/e5.mkv"]);
  await assert.rejects(plexServer({ leaves: [third] }).provider.deletion!("token", "1", "5"), { code: "delete-unclear" });
});

test("Plex: deleting that is switched off, or not said to be on, is refused", async () => {
  for (const allow of [false, undefined, 1, "1"]) {
    const { provider } = plexServer({ allow });
    assert.equal((await provider.changeRights!("token", "1")).delete, "none");
    await assert.rejects(provider.deletion!("token", "1", "9"), { code: "delete-not-allowed" });
  }
  assert.deepEqual(await plexServer().provider.changeRights!("token", "1"), { delete: "all", identify: true, refresh: true });
});

test("Plex: a title without files, or a series without episodes, is refused", async () => {
  await assert.rejects(plexServer({ movie: { Media: [] } }).provider.deletion!("token", "1", "9"), { code: "delete-unclear" });
  await assert.rejects(plexServer({ leaves: [] }).provider.deletion!("token", "1", "3"), { code: "delete-unclear" });
});

test("Plex: another library holds the files by the folders it is made of", async () => {
  const { provider } = plexServer();
  assert.equal(await provider.libraryHolds!("token", "1", films, ["/media/movies/Heat/a.mkv"]), true);
  assert.equal(await provider.libraryHolds!("token", "1", films, ["/media/movies2/a.mkv"]), false);
  await assert.rejects(provider.libraryHolds!("token", "1", shows, ["/x"]), { code: "delete-unclear" });
  await assert.rejects(provider.libraryHolds!("token", "1", { remoteId: "7" }, ["/x"]), { code: "delete-unclear" });
});

test("Plex: a series about to be joined is known with its episodes", async () => {
  const guid = "plex://show/0a";
  const { provider } = plexServer({ page: 2, held: [{ ratingKey: "30", type: "show", title: "Show", guid }] });
  assert.deepEqual(await provider.matchTwin!("token", { remoteId: "1" }, { id: "3", type: "series" }, { name: "Show", guid }), { id: "30", episodeIds: ["5", "6", "7"] });
});

test("Plex: a key that is not one number never becomes a delete", async () => {
  const { provider, calls } = plexServer();
  for (const id of ["9,10", "9/../10", "", "abc"]) await assert.rejects(provider.deleteItem!("token", id), { code: "invalid-response" });
  assert.deepEqual(calls, []);
});

test("Plex: only titles with an address of its own are offered, and the held one is found by it", async () => {
  const guid = "plex://movie/5d7768244de0ee001fcc7fed";
  const { provider, calls } = transport(({ operation, args }) => {
    switch (operation) {
      case "searchMatches": return { MediaContainer: { size: 5, SearchResult: args.title === "nothing" ? undefined : [
        { guid, name: "Metropolis", year: 1927, summary: "A city.", thumb: "https://images.example/p.jpg" },
        { guid: "com.plexapp.agents.imdb://tt0017136?lang=en", name: "Metropolis" },
        { guid: "plex://show/5d7768244de0ee001fcc7fed", name: "Metropolis" },
        { guid, year: 1927 },
        { guid, name: "Metropolis", year: "1927", thumb: "http://192.168.1.2/p.jpg" },
      ] } };
      case "sectionAll": return { MediaContainer: { Metadata: [
        { ratingKey: "9", type: "movie", title: "Metropolis", guid }, { ratingKey: "12", type: "movie", title: "Metropolis", guid },
      ].filter((row) => args.guid === row.guid) } };
      case "applyMatch": case "refreshItem": return {};
      default: throw new Error(`unexpected ${operation}`);
    }
  });
  const found = await provider.searchMatches!("token", { id: "9", type: "movie" }, { title: "TT0017136", year: 1927 });
  assert.deepEqual(found, [
    { name: "Metropolis", guid, year: 1927, overview: "A city.", image: "https://images.example/p.jpg" },
    { name: "Metropolis", guid },
  ]);
  assert.deepEqual(calls[0]!.args, { ratingKey: "9", title: "tt0017136", year: 1927 });
  assert.deepEqual(await provider.searchMatches!("token", { id: "9", type: "movie" }, { title: "nothing" }), []);
  const library = { remoteId: "1", type: "movie" as const };
  assert.deepEqual(await provider.matchTwin!("token", library, { id: "9", type: "movie" }, found[0]!), { id: "12", episodeIds: [] });
  assert.equal(await provider.matchTwin!("token", library, { id: "9", type: "movie" }, { name: "x", guid: "plex://movie/00" }), undefined);
  await provider.applyMatch!("token", "9", found[0]!);
  await provider.refreshItem!("token", "9");
  assert.deepEqual(calls.slice(-2).map(({ operation, args }) => [operation, args]), [
    ["applyMatch", { ratingKey: "9", guid, name: "Metropolis", year: 1927 }], ["refreshItem", { ratingKey: "9" }],
  ]);
});
