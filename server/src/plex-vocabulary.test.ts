import assert from "node:assert/strict";
import { test } from "node:test";
import { createMediaServerTransport, createMediaServerTransportFor, type MediaServerFetch } from "./media-server-security.js";
import { jellyfinVocabulary } from "./media-server-security.js";
import { plexDevOverrides, readPlexDevOverrides } from "./plex-dev.js";
import { createPlexTvVocabulary, plexTvVocabulary, plexVocabulary } from "./plex-vocabulary.js";

const host = "192-168-1-5.0123456789abcdef0123456789abcdef.plex.direct";
const lookupAll = async () => [{ address: "93.184.216.34", family: 4 }];

test("Plex identity refuses a token and owner operations carry the fixed headers", async () => {
  const requests: Array<{ url: string; headers: Headers }> = [];
  const fetch: MediaServerFetch = async (url, init) => {
    requests.push({ url, headers: new Headers(init.headers) });
    return new Response(JSON.stringify({ MediaContainer: {} }), { headers: { "content-type": "application/json" } });
  };
  const transport = createMediaServerTransport(
    { baseUrl: `https://${host}:32400`, allowLan: false, allowLoopback: false, deviceId: "mconn_client" },
    { lookupAll, fetch },
    plexVocabulary,
  );
  await assert.rejects(transport.requestJson("identity", {}, "secret"), { code: "invalid-input" });
  await transport.requestJson("identity", {});
  await transport.requestJson("ownerProbe", {}, "server-token");
  await transport.requestJson("sections", {}, "server-token");
  assert.equal(requests[0]!.url, `https://${host}:32400/identity`);
  for (const request of requests) {
    assert.equal(request.headers.get("accept"), "application/json");
    assert.equal(request.headers.get("x-plex-product"), "Stremio Offline");
    assert.equal(request.headers.get("x-plex-client-identifier"), "mconn_client");
    assert.equal(request.headers.get("x-plex-platform"), "Node");
    assert.equal(request.headers.get("x-plex-device"), "Server");
  }
  assert.equal(requests[0]!.headers.get("x-plex-token"), null);
  assert.equal(requests[1]!.headers.get("x-plex-token"), "server-token");
  assert.equal(requests[2]!.headers.get("x-plex-token"), "server-token");
  await transport.close();
});

test("the Plex factory refuses non-direct and insecure addresses", () => {
  for (const baseUrl of ["https://media.example", "http://192-168-1-5.0123456789abcdef0123456789abcdef.plex.direct:32400"]) {
    assert.throws(
      () => createMediaServerTransportFor("plex", { baseUrl, allowLan: false, allowLoopback: false }),
      { code: "invalid-input" },
    );
  }
});

test("Plex builds only validated original, artwork and subtitle URLs", async () => {
  const section = plexVocabulary.json("https://plex.example", "sectionAll", {
    key: "1",
    type: 1,
    sort: "titleSort",
    start: 20,
    size: 200,
    title: "Alien",
  });
  assert.equal(
    section.url,
    "https://plex.example/library/sections/1/all?type=1&sort=titleSort&includeGuids=1&title=Alien",
  );
  assert.deepEqual(section.headers, {
    "x-plex-container-start": "20",
    "x-plex-container-size": "200",
  });
  assert.throws(
    () => plexVocabulary.json("https://plex.example", "sectionAll", {
      key: "1/2", type: 1, sort: "titleSort", start: 0, size: 1,
    } as never),
    { code: "invalid-input" },
  );
  assert.throws(
    () => plexVocabulary.json("https://plex.example", "sectionAll", {
      key: "1", type: 1, sort: "titleSort", start: 0, size: 1, guid: "https://evil.example/x",
    } as never),
    { code: "invalid-input" },
  );

  assert.equal(
    plexVocabulary.original("https://plex.example", {
      itemId: "2",
      mediaSourceId: "3",
      method: "GET",
      path: "/library/parts/3/1796682542/file.mkv",
    }),
    "https://plex.example/library/parts/3/1796682542/file.mkv",
  );
  assert.throws(
    () => plexVocabulary.original("https://plex.example", { itemId: "2", mediaSourceId: "3", method: "GET" }),
    { code: "invalid-input" },
  );
  assert.throws(
    () => plexVocabulary.original("https://plex.example", {
      itemId: "2", mediaSourceId: "4", method: "GET", path: "/library/parts/3/1796682542/file.mkv",
    }),
    { code: "invalid-input" },
  );
  assert.throws(
    () => jellyfinVocabulary.original("http://jelly.example", {
      itemId: "2", mediaSourceId: "3", method: "GET", path: "/library/parts/3/1796682542/file.mkv",
    }),
    { code: "invalid-input" },
  );

  for (const [imageType, size, expected] of [
    ["Primary", "tile", "url=/library/metadata/2/thumb/1796682614&width=300&height=450"],
    ["Primary", "detail", "url=/library/metadata/2/thumb/1796682614&width=600&height=900"],
    ["Backdrop", "tile", "url=/library/metadata/2/art/1796682614&width=640&height=360"],
    ["Backdrop", "detail", "url=/library/metadata/2/art/1796682614&width=1920&height=1080"],
    ["Thumb", "tile", "url=/library/metadata/2/thumb/1796682614&width=300&height=450"],
  ] as const) {
    const url = plexVocabulary.artwork("https://plex.example", {
      target: { kind: "item", id: "2" },
      imageType,
      tag: "1796682614",
      size,
    });
    assert.equal(url, `https://plex.example/photo/:/transcode?${expected}&minSize=1&upscale=0&format=jpg`);
  }
  assert.throws(
    () => plexVocabulary.artwork("https://plex.example", { target: { kind: "item", id: "2" }, imageType: "Primary" }),
    { code: "invalid-input" },
  );
  assert.throws(
    () => plexVocabulary.artwork("https://plex.example", {
      target: { kind: "library", id: "1" }, imageType: "Primary", tag: "1796682614",
    }),
    { code: "invalid-input" },
  );
  assert.throws(
    () => jellyfinVocabulary.asset("http://jelly.example", {
      kind: "subtitle", itemId: "2", mediaSourceId: "3", index: 0, path: "/library/streams/5",
    }),
    { code: "invalid-input" },
  );
});

test("Plex subtitle assets accept text/html but still require SubRip timing", async () => {
  const responses = [
    new Response("1\n00:00:01,000 --> 00:00:02,000\nHello\n", {
      headers: { "content-type": "text/html" },
    }),
    new Response("<html>not a subtitle</html>", {
      headers: { "content-type": "text/html" },
    }),
  ];
  const transport = createMediaServerTransport(
    { baseUrl: `https://${host}:32400`, allowLan: false, allowLoopback: false },
    { lookupAll, fetch: async () => responses.shift()! },
    plexVocabulary,
  );
  const asset = await transport.requestAsset({
    kind: "subtitle", itemId: "2", mediaSourceId: "3", index: 0, path: "/library/streams/5",
  }, "token");
  assert.equal(asset.contentType, "application/x-subrip");
  await assert.rejects(transport.requestAsset({
    kind: "subtitle", itemId: "2", mediaSourceId: "3", index: 0, path: "/library/streams/7",
  }, "token"), { code: "invalid-response" });
  await transport.close();
});

test("Plex original and subtitle statuses map to playback and credential errors", async () => {
  const expected = new Map([
    [401, { code: "authentication-required", message: "The media server refused the credentials." }],
    [403, { code: "playback-not-allowed", message: "The media server does not allow playback of this item." }],
    [404, { code: "not-found", message: "The media server has no such item." }],
    [503, { code: "playback-not-allowed", message: "The media server refused the stream." }],
    [509, { code: "playback-not-allowed", message: "The media server refused the stream." }],
  ] as const);
  for (const [status, wanted] of expected) {
    const transport = createMediaServerTransport(
      { baseUrl: `https://${host}:32400`, allowLan: false, allowLoopback: false },
      { lookupAll, fetch: async () => new Response(null, { status }) },
      plexVocabulary,
    );
    const matches = (error: unknown) => {
      const mediaError = error as { code?: string; message?: string; status?: number };
      assert.equal(mediaError.code, wanted.code);
      assert.equal(mediaError.message, wanted.message);
      assert.equal(mediaError.status, status);
      return true;
    };
    await assert.rejects(transport.requestOriginal({
      itemId: "2",
      mediaSourceId: "3",
      method: "GET",
      path: "/library/parts/3/1796682542/file.mkv",
    }, "token"), matches);
    await assert.rejects(transport.requestAsset({
      kind: "subtitle",
      itemId: "2",
      mediaSourceId: "3",
      index: 0,
      path: "/library/streams/5",
    }, "token"), matches);
    await transport.close();
  }
});

test("a Plex suffix range reuses the validated original path on its HEAD probe and GET", async () => {
  const requests: Array<{ method: string; range: string | null; path: string }> = [];
  const transport = createMediaServerTransport(
    { baseUrl: `https://${host}:32400`, allowLan: false, allowLoopback: false },
    {
      lookupAll,
      fetch: async (url, init) => {
        const headers = new Headers(init.headers);
        requests.push({ method: String(init.method), range: headers.get("range"), path: new URL(url).pathname });
        if (init.method === "HEAD") return new Response(null, { headers: { "content-length": "10" } });
        return new Response("x", {
          status: 206,
          headers: { "content-range": "bytes 9-9/10", "content-length": "1", "content-type": "video/mp4" },
        });
      },
    },
    plexVocabulary,
  );
  const response = await transport.requestOriginal({
    itemId: "2",
    mediaSourceId: "3",
    method: "GET",
    range: "bytes=-1",
    path: "/library/parts/3/1796682542/file.mkv",
  }, "token");
  await response.body?.cancel();
  assert.deepEqual(requests.map((request) => request.method), ["HEAD", "GET"]);
  assert.deepEqual(requests.map((request) => request.path), [
    "/library/parts/3/1796682542/file.mkv",
    "/library/parts/3/1796682542/file.mkv",
  ]);
  assert.deepEqual(requests.map((request) => request.range), [null, "bytes=9-9"]);
  await transport.close();
});

test("the plex.tv vocabulary uses only fixed hosts and creates a strong PIN with POST", async () => {
  const requests: Array<{ method: string; url: string; body: string; headers: Headers }> = [];
  const transport = createMediaServerTransport(
    { baseUrl: "https://plex.tv", allowLan: false, allowLoopback: false, deviceId: "mconn_pin" },
    {
      lookupAll,
      fetch: async (url, init) => {
        requests.push({ method: String(init.method), url, body: String(init.body ?? ""), headers: new Headers(init.headers) });
        return new Response(JSON.stringify({ id: 1, code: "code", expiresIn: 60 }), { headers: { "content-type": "application/json" } });
      },
    },
    plexTvVocabulary,
  );
  await transport.requestJson("createPin", { clientId: "mconn_pin" });
  assert.equal(requests[0]!.method, "POST");
  assert.equal(requests[0]!.url, "https://plex.tv/api/v2/pins?strong=true");
  assert.equal(requests[0]!.headers.get("x-plex-client-identifier"), "mconn_pin");
  assert.equal(requests[0]!.body, "");
  await transport.close();
});

test("Plex development overrides are ignored unless NODE_ENV is development", () => {
  assert.equal(plexDevOverrides.plexTvUrl, undefined);
  assert.equal(plexDevOverrides.allowHttp, false);
  const set = {
    PLEX_DEV_PLEXTV_URL: "http://127.0.0.1:32510/extra?x=1",
    PLEX_DEV_ALLOW_HTTP: "1",
  };
  for (const nodeEnv of ["production", undefined, "test"] as const) {
    const env: NodeJS.ProcessEnv = { ...set };
    if (nodeEnv !== undefined) env.NODE_ENV = nodeEnv;
    const dev = readPlexDevOverrides(env);
    assert.deepEqual(dev, { plexTvUrl: undefined, allowHttp: false });
    assert.throws(
      () => createMediaServerTransportFor("plex", { baseUrl: "http://media.example", allowLan: false, allowLoopback: false }, dev),
      { code: "invalid-input" },
    );
    assert.equal(
      createPlexTvVocabulary(dev).json("https://plex.tv", "createPin", { clientId: "mconn_dev" }).url,
      "https://plex.tv/api/v2/pins?strong=true",
    );
    assert.equal(
      createPlexTvVocabulary(dev).json("https://plex.tv", "resources", { clientId: "mconn_dev" }).url,
      "https://clients.plex.tv/api/v2/resources?includeHttps=1&includeIPv6=1",
    );
  }
  assert.throws(
    () => createMediaServerTransportFor("plex", { baseUrl: "http://media.example", allowLan: false, allowLoopback: false }),
    { code: "invalid-input" },
  );
});

test("development overrides retarget plex.tv and accept an http Plex address", async () => {
  const dev = readPlexDevOverrides({
    NODE_ENV: "development",
    PLEX_DEV_PLEXTV_URL: "http://127.0.0.1:32510/",
    PLEX_DEV_ALLOW_HTTP: "1",
  });
  assert.equal(dev.plexTvUrl, "http://127.0.0.1:32510");
  assert.equal(dev.allowHttp, true);
  const vocabulary = createPlexTvVocabulary(dev);
  assert.equal(vocabulary.json("https://plex.tv", "createPin", { clientId: "mconn_dev" }).url, "http://127.0.0.1:32510/api/v2/pins?strong=true");
  assert.equal(vocabulary.json("https://plex.tv", "pollPin", { clientId: "mconn_dev", pinId: 7 }).url, "http://127.0.0.1:32510/api/v2/pins/7");
  assert.equal(vocabulary.json("https://plex.tv", "user", { clientId: "mconn_dev" }).url, "http://127.0.0.1:32510/api/v2/user");
  assert.equal(
    vocabulary.json("https://clients.plex.tv", "resources", { clientId: "mconn_dev" }).url,
    "http://127.0.0.1:32510/api/v2/resources?includeHttps=1&includeIPv6=1",
  );

  const urls: string[] = [];
  const transport = createMediaServerTransport(
    { baseUrl: dev.plexTvUrl!, allowLan: false, allowLoopback: true, deviceId: "mconn_dev" },
    {
      fetch: async (url) => {
        urls.push(url);
        return new Response(JSON.stringify({ id: 1 }), { headers: { "content-type": "application/json" } });
      },
    },
    vocabulary,
  );
  await transport.requestJson("user", { clientId: "mconn_dev" }, "dev-account-token");
  assert.deepEqual(urls, ["http://127.0.0.1:32510/api/v2/user"]);
  await transport.close();

  const httpServer = createMediaServerTransportFor("plex", {
    baseUrl: "http://media.example:32400",
    allowLan: false,
    allowLoopback: false,
  }, dev);
  await httpServer.close();
  const loopback = createMediaServerTransportFor("plex", {
    baseUrl: "http://127.0.0.1:32500",
    allowLan: false,
    allowLoopback: true,
  }, dev);
  await loopback.close();
  assert.throws(
    () => createMediaServerTransportFor("plex", { baseUrl: "http://127.0.0.1:32500", allowLan: false, allowLoopback: false }, dev),
    { code: "unsafe-address" },
  );
  assert.throws(
    () => createMediaServerTransportFor("plex", { baseUrl: "http://10.0.0.8:32400", allowLan: false, allowLoopback: false }, dev),
    { code: "unsafe-address" },
  );
  assert.throws(
    () => createMediaServerTransportFor("plex", { baseUrl: "https://media.example", allowLan: false, allowLoopback: false }, dev),
    { code: "invalid-input" },
  );

  const httpOnly = readPlexDevOverrides({ NODE_ENV: "development", PLEX_DEV_ALLOW_HTTP: "1" });
  assert.equal(httpOnly.plexTvUrl, undefined);
  const named = createMediaServerTransportFor("plex", { baseUrl: "http://media.example", allowLan: false, allowLoopback: false }, httpOnly);
  await named.close();
  assert.equal(
    createPlexTvVocabulary(httpOnly).json("https://plex.tv", "user", { clientId: "mconn_dev" }).url,
    "https://plex.tv/api/v2/user",
  );

  const urlOnly = readPlexDevOverrides({ NODE_ENV: "development", PLEX_DEV_PLEXTV_URL: "http://127.0.0.1:32510" });
  assert.equal(urlOnly.allowHttp, false);
  assert.throws(
    () => createMediaServerTransportFor("plex", { baseUrl: "http://media.example", allowLan: false, allowLoopback: false }, urlOnly),
    { code: "invalid-input" },
  );
  assert.throws(
    () => readPlexDevOverrides({ NODE_ENV: "development", PLEX_DEV_PLEXTV_URL: "http://127.0.0.1:32510/api" }),
    { code: "invalid-input" },
  );
});

test("a Plex delete names exactly one number", async () => {
  const requests: Array<{ url: string; method?: string }> = [];
  const transport = createMediaServerTransport(
    { baseUrl: `https://${host}:32400`, allowLan: false, allowLoopback: false },
    { lookupAll, fetch: async (url, init) => { requests.push({ url, method: init.method }); return new Response(null, { status: 200 }); } },
    plexVocabulary,
  );
  await transport.requestJson("deleteItem", { ratingKey: "12" }, "tok");
  assert.deepEqual(requests, [{ url: `https://${host}:32400/library/metadata/12`, method: "DELETE" }]);
  for (const ratingKey of ["12,13", "12/children", "../12", "", 12]) {
    await assert.rejects(transport.requestJson("deleteItem", { ratingKey: ratingKey as string }, "tok"), { code: "invalid-input" });
  }
  await assert.rejects(transport.requestJson("deleteItem", { ratingKey: "12" }), { code: "authentication-required" });
  assert.equal(requests.length, 1);
  await transport.close();
});

test("a Plex title is identified only by an address Plex itself uses", async () => {
  const requests: string[] = [];
  const transport = createMediaServerTransport(
    { baseUrl: `https://${host}:32400`, allowLan: false, allowLoopback: false },
    { lookupAll, fetch: async (url, init) => { requests.push(`${init.method} ${url.split(":32400")[1]}`); return url.includes("/matches") ? new Response("{}", { status: 200, headers: { "content-type": "application/json" } }) : new Response("", { status: 200, headers: { "content-type": "text/html" } }); } },
    plexVocabulary,
  );
  const guid = "plex://movie/5d7768244de0ee001fcc7fed";
  await transport.requestJson("searchMatches", { ratingKey: "12", title: "A & B", year: 1927 }, "tok");
  await transport.requestJson("applyMatch", { ratingKey: "12", guid, name: "A & B" }, "tok");
  await transport.requestJson("refreshItem", { ratingKey: "12" }, "tok");
  await transport.requestJson("lookAgain", { key: "3", path: "/films/A & B" }, "tok");
  await transport.requestJson("lookAgain", { key: "3" }, "tok");
  await assert.rejects(transport.requestJson("lookAgain", { key: "3", path: "films" }, "tok"), { code: "invalid-input" });
  await transport.requestJson("watched", { ratingKey: "12", on: true }, "tok");
  await transport.requestJson("watched", { ratingKey: "12", on: false }, "tok");
  await transport.requestJson("rate", { ratingKey: "12", rating: 8 }, "tok");
  await transport.requestJson("rate", { ratingKey: "12" }, "tok");
  await assert.rejects(transport.requestJson("rate", { ratingKey: "12", rating: 0 }, "tok"), { code: "invalid-input" });
  const expected = [
    "GET /library/metadata/12/matches?manual=1&title=A+%26+B&year=1927",
    "PUT /library/metadata/12/match?guid=plex%3A%2F%2Fmovie%2F5d7768244de0ee001fcc7fed&name=A+%26+B",
    "PUT /library/metadata/12/refresh",
    "GET /library/sections/3/refresh?path=%2Ffilms%2FA+%26+B",
    "GET /library/sections/3/refresh",
    "PUT /:/scrobble?key=12&identifier=com.plexapp.plugins.library",
    "PUT /:/unscrobble?key=12&identifier=com.plexapp.plugins.library",
    "PUT /:/rate?key=12&identifier=com.plexapp.plugins.library&rating=8",
    "PUT /:/rate?key=12&identifier=com.plexapp.plugins.library&rating=-1",
  ];
  assert.deepEqual(requests, expected);
  for (const bad of ["imdb://tt0017136", "plex://episode/5d77", "plex://movie/../9", "http://127.0.0.1/", ""]) {
    await assert.rejects(transport.requestJson("applyMatch", { ratingKey: "12", guid: bad, name: "A" }, "tok"), { code: "invalid-input" });
  }
  await assert.rejects(transport.requestJson("applyMatch", { ratingKey: "12/../13", guid, name: "A" }, "tok"), { code: "invalid-input" });
  await assert.rejects(transport.requestJson("searchMatches", { ratingKey: "12", title: "A", year: 1 }, "tok"), { code: "invalid-input" });
  await assert.rejects(transport.requestJson("refreshItem", { ratingKey: "12", force: 1 } as never, "tok"), { code: "invalid-input" });
  assert.deepEqual(requests, expected);
  await transport.close();
});
