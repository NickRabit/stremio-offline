import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeError, ApiError, api, ChildRefusedError, logDownloadUrl, subtitleUrl } from "./api";
import { setChildSession } from "./child-policy";
import { resetUpdateStateForTests, updatePending } from "./app-update";
import { rememberDeviceName } from "./device-name";
import { networkAway, resetNetworkForTests } from "./network-place";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetUpdateStateForTests();
  resetNetworkForTests();
  setChildSession(null);
  localStorage.clear();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  resetUpdateStateForTests();
  resetNetworkForTests();
  setChildSession(null);
  vi.unstubAllGlobals();
});

const optionsOf = (call = 0) => fetchMock.mock.calls[call][1] as RequestInit;

describe("request", () => {
  it("notes a different server version on successful responses", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify([]), {
      status: 200,
      headers: { "content-type": "application/json", "x-app-version": "9.8.7-server" },
    }));
    await api.addons();
    expect(updatePending()).toBe(true);
  });

  it("notes a different server version before reporting an unsuccessful response", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: "No access" }), {
      status: 403,
      headers: { "content-type": "application/json", "x-app-version": "9.8.7-server" },
    }));
    await expect(api.addons()).rejects.toBeInstanceOf(ApiError);
    expect(updatePending()).toBe(true);
  });

  it("notes x-network before parsing the response body", async () => {
    fetchMock.mockResolvedValue(new Response("{", {
      status: 200,
      headers: { "content-type": "application/json", "x-network": "away" },
    }));
    await expect(api.addons()).rejects.toBeInstanceOf(ApiError);
    expect(networkAway()).toBe(true);
  });

  it("rejects a source list whose addon did not answer", async () => {
    fetchMock.mockResolvedValue(new Response("[]", { status: 200, headers: { "content-type": "application/json", "x-source-failed": "1" } }));
    await expect(api.streams("movie", "tt1", "down")).rejects.toMatchObject({ code: "SOURCE_FAILED" });
  });

  it("tolerates a response mock whose headers have no get method", async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 204, headers: {}, json: async () => ({}) } as Response);
    await expect(api.addons()).resolves.toBeUndefined();
  });

  it("asks the network endpoint", async () => {
    fetchMock.mockResolvedValue(json({ away: true }));
    await expect(api.network()).resolves.toEqual({ away: true });
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/network");
  });

  it("returns the parsed body", async () => {
    fetchMock.mockResolvedValue(json([{ key: "alpha" }]));
    await expect(api.addons()).resolves.toEqual([{ key: "alpha" }]);
  });

  it("sends JSON by default", async () => {
    fetchMock.mockResolvedValue(json({}));
    await api.addAddon("https://addon.example/manifest.json", "both");
    expect(optionsOf().headers).toMatchObject({ "content-type": "application/json" });
    expect(optionsOf().body).toBe(JSON.stringify({ url: "https://addon.example/manifest.json", role: "both" }));
  });

  it("sends a stored device name with password and code sign-in only when present", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ username: "ada" })));
    await api.login("ada", "secret", true);
    expect(JSON.parse(String(optionsOf(0).body))).not.toHaveProperty("deviceName");
    await api.loginCode({ challenge: "ch", code: "123456" });
    expect(JSON.parse(String(optionsOf(1).body))).not.toHaveProperty("deviceName");

    rememberDeviceName("Living room TV");
    await api.login("ada", "secret", true);
    expect(JSON.parse(String(optionsOf(2).body))).toMatchObject({ deviceName: "Living room TV" });
    await api.loginCode({ challenge: "ch", code: "123456" });
    expect(JSON.parse(String(optionsOf(3).body))).toMatchObject({ deviceName: "Living room TV" });
  });

  it("asks the library identity and match endpoints", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({})));
    await api.libraryIdentity("Foo/Bar");
    expect(String(fetchMock.mock.calls[0][0])).toContain("/api/library/identity?path=Foo%2FBar");
    await api.matchLibraryItem({ path: "Foo", id: "tt1", type: "movie" });
    expect(optionsOf(1).method).toBe("POST");
    expect(optionsOf(1).body).toBe(JSON.stringify({ path: "Foo", id: "tt1", type: "movie" }));
    await api.startLibraryScan();
    expect(String(fetchMock.mock.calls[2][0])).toBe("/api/library/scan");
    expect(optionsOf(2).method).toBe("POST");
  });

  it("sends film series grouping and an open series only when asked", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ path: "", items: [], total: 0, pending: false })));
    await api.browse({ path: "Films", groupSeries: false });
    expect(String(fetchMock.mock.calls[0][0])).not.toContain("groupSeries");
    expect(String(fetchMock.mock.calls[0][0])).not.toContain("series=");
    await api.browse({ path: "Films", groupSeries: true, series: 42 });
    const url = new URL(String(fetchMock.mock.calls[1][0]), "http://localhost");
    expect(url.searchParams.get("groupSeries")).toBe("1");
    expect(url.searchParams.get("series")).toBe("42");
  });

  it("sends a title status filter only when one is chosen", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ path: "", items: [], total: 0, pending: false })));
    await api.browse({ path: "Films", status: "dropped" });
    expect(new URL(String(fetchMock.mock.calls[0][0]), "http://localhost").searchParams.get("status")).toBe("dropped");
    await api.browse({ path: "Films" });
    expect(String(fetchMock.mock.calls[1][0])).not.toContain("status=");
  });

  it("carries a resolved catalogue name as the remote streams name filter", async () => {
    fetchMock.mockResolvedValue(json({ streams: [] }));
    await api.remoteLibraryStreams("lib/1", "series", "tt5:1:2", undefined, "Show & Order");
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/remote-libraries/lib%2F1/streams/series/tt5%3A1%3A2?name=Show+%26+Order");
  });

  it("sends no name filter when a source has no catalogue title", async () => {
    fetchMock.mockResolvedValue(json({ streams: [] }));
    await api.remoteLibraryStreams("lib/1", "series", "tt5:1:2");
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/remote-libraries/lib%2F1/streams/series/tt5%3A1%3A2");
  });

  it("carries the server's classification and shows the reference of an unexplained failure", async () => {
    fetchMock.mockResolvedValue(json({ error: "Something broke.", category: "internal", retry: "manual", reference: "3157a2f8" }, 400));
    const error = await api.addons().catch((caught: unknown) => caught) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect(error.category).toBe("internal");
    expect(error.retry).toBe("manual");
    expect(error.reference).toBe("3157a2f8");
    expect(describeError(error)).toContain("3157a2f8");
  });

  it("adds no reference to a failure the server explained", async () => {
    fetchMock.mockResolvedValue(json({ error: "The item was not found.", messageKey: "err.itemNotFound", category: "configuration", retry: "action" }, 400));
    const error = await api.addons().catch((caught: unknown) => caught) as ApiError;
    expect(describeError(error)).not.toMatch(/Reference|Kód/);
  });

  it("does not try to parse an empty response", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(api.deleteAddon("alpha")).resolves.toBeUndefined();
  });

  it("asks the person search with query, language and abort signal", async () => {
    fetchMock.mockResolvedValue(json({ people: [] }));
    const controller = new AbortController();
    await api.searchPeople("Brad Pitt", "cs", controller.signal);
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/person/search?query=Brad+Pitt&language=cs");
    expect(optionsOf().signal).toBeInstanceOf(AbortSignal);
  });

  it("cancels a local source read when the caller aborts", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementation((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    const promise = api.localStreams("movie", "tt1", controller.signal);
    controller.abort();
    await expect(promise).rejects.toThrow();
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/local-streams/movie/tt1");
  });

  it("carries the status and code of a failure up to the caller", async () => {
    fetchMock.mockResolvedValue(json({ error: "Not signed in", code: "AUTH" }, 401));
    const error = await api.addons().catch((caught) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: "Not signed in", status: 401, code: "AUTH" });
  });

  it("falls back to the status when the body carries no message", async () => {
    fetchMock.mockResolvedValue(new Response("<html>gateway</html>", { status: 502 }));
    await expect(api.addons()).rejects.toMatchObject({ message: "HTTP 502", status: 502, code: undefined });
  });

  it("says the server cannot be reached rather than the browser's own network error", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    const error = await api.addons().catch((value: unknown) => value);
    expect(error).toMatchObject({ status: 0, code: "NETWORK_ERROR" });
    expect(describeError(error)).toBe("The server cannot be reached. Check that it is running and try again.");
  });

  it("tells the phone app that a request found no server, and nothing after an answer", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/0.9.25" });
    vi.stubGlobal("window", Object.assign(Object.create(globalThis.window ?? null), { webkit: { messageHandlers: { stremioOffline: { postMessage } } } }));
    try {
      fetchMock.mockResolvedValueOnce(json({ error: "No" }, 500));
      await api.addons().catch(() => undefined);
      expect(postMessage).not.toHaveBeenCalled();
      fetchMock.mockRejectedValueOnce(new TypeError("Load failed"));
      await api.addons().catch(() => undefined);
      expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "unreachable" });
      // A proxy whose server is gone, and the page of a hotel in its place.
      fetchMock.mockResolvedValueOnce(new Response("<html>gateway</html>", { status: 502 }));
      await api.addons().catch(() => undefined);
      expect(postMessage).toHaveBeenCalledTimes(2);
      fetchMock.mockResolvedValueOnce(new Response("<!doctype html>", { status: 200 }));
      await api.addons().catch(() => undefined);
      expect(postMessage).toHaveBeenCalledTimes(3);
      fetchMock.mockResolvedValueOnce(new Response("<html>Welcome to our Wi-Fi</html>", { status: 401 }));
      expect(await api.addons().catch((error: unknown) => error)).toMatchObject({ status: 502, code: "BAD_RESPONSE" });
      expect(postMessage).toHaveBeenCalledTimes(4);
      fetchMock.mockResolvedValueOnce(json({ error: "The addon failed" }, 502));
      await api.addons().catch(() => undefined);
      expect(postMessage).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("says the answer could not be read when a success is not JSON, such as a proxy's sign-in page", async () => {
    fetchMock.mockResolvedValue(new Response("<!doctype html><title>Sign in</title>", { status: 200, headers: { "content-type": "text/html" } }));
    const error = await api.addons().catch((value: unknown) => value);
    expect(error).toMatchObject({ status: 200, code: "BAD_RESPONSE" });
    expect(describeError(error)).not.toMatch(/Unexpected token|JSON/);
  });

  it("reads Safari's own error for an answer that is not JSON, and tells our older server from a foreign page", async () => {
    const page = (headers?: HeadersInit) => Object.assign(new Response("<!doctype html>", { headers }), {
      json: () => Promise.reject(new DOMException("The string did not match the expected pattern.", "SyntaxError")),
    });
    fetchMock.mockResolvedValueOnce(page());
    expect(await api.addons().catch((value: unknown) => value)).toMatchObject({ status: 200, code: "BAD_RESPONSE" });
    fetchMock.mockResolvedValueOnce(page({ "x-app-version": "0.9.21" }));
    const error = await api.addons().catch((value: unknown) => value);
    expect(error).toMatchObject({ status: 404, code: "OLDER_SERVER" });
    expect(describeError(error)).toBe("The server cannot do this yet. Update it to a newer version.");
  });

  it("leaves a caller's own abort as it was", async () => {
    fetchMock.mockRejectedValue(new DOMException("aborted", "AbortError"));
    await expect(api.addons()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("turns a timeout into a 408, not an abort nobody can read", async () => {
    fetchMock.mockRejectedValue(new DOMException("timed out", "TimeoutError"));
    await expect(api.addons()).rejects.toMatchObject({ status: 408 });
  });

  it("gives every call a deadline", async () => {
    fetchMock.mockResolvedValue(json([]));
    await api.addons();
    expect(optionsOf().signal).toBeInstanceOf(AbortSignal);
  });

  it("coalesces concurrent identical GETs only while one is in flight", async () => {
    let resolve!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((done) => { resolve = done; }));

    const first = api.follows();
    const second = api.follows();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolve(json({ follows: [] }));
    await expect(Promise.all([first, second])).resolves.toEqual([[], []]);

    fetchMock.mockResolvedValue(json({ follows: [] }));
    await api.follows();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never hands a read started before a write to a read asked after it", async () => {
    const resolvers: Array<(response: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((done) => { resolvers.push(done); }));
    const before = api.watchlist();
    const write = api.setWatchlist({ type: "movie", id: "tt1", favorite: false });
    const after = api.watchlist();
    // The write and a new read go out: the read asked after the write sees its result.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    resolvers[0]!(json([]));
    resolvers[1]!(json({ key: "movie:tt1", favorite: false }));
    resolvers[2]!(json([{ key: "movie:tt1" }]));
    await expect(before).resolves.toEqual([]);
    await write;
    await expect(after).resolves.toEqual([{ key: "movie:tt1" }]);
  });

  it("does not share a read across a sign-in as somebody else", async () => {
    const resolvers: Array<(response: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((done) => { resolvers.push(done); }));
    const old = api.follows();
    const signIn = api.login("bob", "secret", false);
    const fresh = api.follows();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    resolvers[0]!(json({ follows: [{ id: "alice" }] }));
    resolvers[1]!(json({ username: "bob", role: "user" }));
    resolvers[2]!(json({ follows: [] }));
    await old; await signIn;
    await expect(fresh).resolves.toEqual([]);
  });

  it("never coalesces a POST", async () => {
    const resolvers: Array<(response: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((done) => { resolvers.push(done); }));
    const first = api.addAddon("https://one.example/manifest.json", "catalog");
    const second = api.addAddon("https://two.example/manifest.json", "catalog");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const resolve of resolvers) resolve(json({ key: "addon" }));
    await Promise.all([first, second]);
  });

  it("rejects every coalesced caller on failure and starts clean next time", async () => {
    let reject!: (error: unknown) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((_resolve, fail) => { reject = fail; }));
    const first = api.follows().catch((error: unknown) => error);
    const second = api.follows().catch((error: unknown) => error);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const failure = new TypeError("Failed to fetch");
    reject(failure);
    const firstError = await first;
    const secondError = await second;
    expect(firstError).toMatchObject({ status: 0, code: "NETWORK_ERROR" });
    expect(secondError).toBe(firstError);

    fetchMock.mockResolvedValue(json({ follows: [] }));
    await expect(api.follows()).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("child request policy", () => {
  it("rejects a refused request before fetch", async () => {
    setChildSession({ child: true, catalogue: false });
    await expect(api.downloads()).rejects.toBeInstanceOf(ChildRefusedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("lets an allowed request go out", async () => {
    setChildSession({ child: true, catalogue: false });
    fetchMock.mockResolvedValue(json({ uiLanguage: "en" }));
    await expect(api.settings()).resolves.toMatchObject({ uiLanguage: "en" });
    expect(fetchMock).toHaveBeenCalledWith("/api/settings", expect.any(Object));
  });

  it("refuses an avatar upload before a child sends it", async () => {
    setChildSession({ child: true, catalogue: true });
    await expect(api.uploadAvatar(new Blob(["image"], { type: "image/png" })))
      .rejects.toBeInstanceOf(ChildRefusedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("turns a server not-allowed answer into a child refusal for a child", async () => {
    setChildSession({ child: true, catalogue: true });
    fetchMock.mockResolvedValue(json({ error: "This account may not do that.", messageKey: "err.notAllowed" }, 403));
    await expect(api.exportSettings()).rejects.toBeInstanceOf(ChildRefusedError);
  });

  it("keeps an ordinary not-allowed answer as an ApiError outside a child session", async () => {
    fetchMock.mockResolvedValue(json({ error: "This account may not do that.", messageKey: "err.notAllowed" }, 403));
    const error = await api.exportSettings().catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).not.toBeInstanceOf(ChildRefusedError);
  });

  it("does not apply the child guard when no child session is set", async () => {
    fetchMock.mockResolvedValue(json({ jobs: [], deviceTransfers: [] }));
    await expect(api.downloads()).resolves.toMatchObject({ jobs: [] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("avatar requests", () => {
  it("uploads the blob as the raw body with its own content type", async () => {
    const image = new Blob(["image bytes"], { type: "image/webp" });
    fetchMock.mockResolvedValue(json({ avatar: { kind: "custom", url: "/api/avatar/usr_1?v=2" } }));
    await api.uploadAvatar(image);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/auth/avatar/image");
    expect(optionsOf()).toMatchObject({ method: "PUT", body: image, headers: { "content-type": "image/webp" } });
  });
});

describe("early startup GETs", () => {
  const isolatedApi = async () => {
    vi.resetModules();
    return import("./api");
  };

  it("asks settings early only once /api/auth/me names an account", async () => {
    const { startStartupGets } = await isolatedApi();
    const urls = () => fetchMock.mock.calls.map((call) => String(call[0]));
    fetchMock.mockImplementation(async (url: string) => url === "/api/auth/me" ? json({ setup: true, language: "en" }) : json({}));
    startStartupGets();
    await vi.waitFor(() => expect(urls()).toEqual(expect.arrayContaining(["/api/auth/me", "/api/status"])));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(urls()).not.toContain("/api/settings");

    const second = await isolatedApi();
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => url === "/api/auth/me" ? json({ username: "alice", role: "admin" }) : json({}));
    second.startStartupGets();
    await vi.waitFor(() => expect(urls()).toContain("/api/settings"));
  });

  it("hands an early GET to one reader and then fetches again", async () => {
    const { api, startEarlyGets } = await isolatedApi();
    fetchMock
      .mockResolvedValueOnce(json({ username: "alice", role: "admin", language: "en" }))
      .mockResolvedValueOnce(json({ username: "alice", role: "admin", language: "en" }));

    startEarlyGets(["/api/auth/me"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(api.me()).resolves.toMatchObject({ username: "alice" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(api.me()).resolves.toMatchObject({ username: "alice" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("hands an early 401 to its first reader without asking twice, and reports no unhandled rejection", async () => {
    const { api, startEarlyGets } = await isolatedApi();
    fetchMock
      .mockResolvedValueOnce(json({ error: "Not signed in" }, 401))
      .mockResolvedValueOnce(json({ username: "alice", role: "admin", language: "en" }));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      startEarlyGets(["/api/auth/me"]);
      await new Promise((resolve) => setTimeout(resolve, 0));

      await expect(api.me()).rejects.toMatchObject({ status: 401 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await expect(api.me()).resolves.toMatchObject({ username: "alice" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not hand out an early GET asked before a write", async () => {
    const { api, startEarlyGets } = await isolatedApi();
    fetchMock
      .mockResolvedValueOnce(json({ username: "alice", role: "admin", language: "en" }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(json({ username: "alice", role: "admin", language: "en" }));

    startEarlyGets(["/api/auth/me"]);
    await api.logout();
    await expect(api.me()).resolves.toMatchObject({ username: "alice" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("drops an early GET nobody takes within ten seconds", async () => {
    vi.useFakeTimers();
    try {
      const { api, startEarlyGets } = await isolatedApi();
      fetchMock
        .mockResolvedValueOnce(json({ username: "alice", role: "admin", language: "en" }))
        .mockResolvedValueOnce(json({ username: "alice", role: "admin", language: "en" }));

      startEarlyGets(["/api/auth/me"]);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(api.me()).resolves.toMatchObject({ username: "alice" });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("query building", () => {
  const url = (call = 0) => fetchMock.mock.calls[call][0] as string;
  const catalog = { addonKey: "alpha", addonName: "Alpha", type: "movie", id: "top" };

  it("leaves out the parameters that were not given", async () => {
    fetchMock.mockResolvedValue(json([]));
    await api.catalog(catalog);
    expect(url()).toBe("/api/catalog?addon=alpha&type=movie&id=top");
  });

  it("includes the ones that were", async () => {
    fetchMock.mockResolvedValue(json([]));
    await api.catalog(catalog, "duna", 25, "sci-fi");
    expect(url()).toBe("/api/catalog?addon=alpha&type=movie&id=top&search=duna&skip=25&genre=sci-fi");
  });

  it("sends named catalogue extras and their page offset", async () => {
    fetchMock.mockResolvedValue(json([]));
    await api.catalogPage("alpha", "movie", "studio", { studio: "example" }, 25);
    expect(url()).toBe("/api/catalog?addon=alpha&type=movie&id=studio&extra.studio=example&skip=25");
  });

  it("escapes identifiers that would otherwise break the path", async () => {
    fetchMock.mockResolvedValue(json({}));
    await api.meta("series", "tt123:1:2", "cs");
    expect(url()).toBe("/api/meta/series/tt123%3A1%3A2?language=cs");
  });

  it("asks for title extras with the same language encoding as metadata", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({})));
    await api.titleExtras("series", "tt123:1:2", "cs");
    await api.titleExtras("movie", "tt1");
    expect(url(0)).toBe("/api/meta/series/tt123%3A1%3A2/extras?language=cs");
    expect(url(1)).toBe("/api/meta/movie/tt1/extras");
  });

  it("adds the addon filter to streams only when one is picked", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json([])));
    await api.streams("movie", "tt1");
    await api.streams("movie", "tt1", "alpha");
    expect(url(0)).toBe("/api/streams/movie/tt1");
    expect(url(1)).toBe("/api/streams/movie/tt1?addon=alpha");
  });

  it("builds a catalogue-scoped search query", async () => {
    fetchMock.mockResolvedValue(json({ items: [], cursor: "", hasMore: false, sources: 0 }));
    await api.search("dune", { type: "series", cursor: "next", addonKey: "alpha", catalogType: "series", catalogId: "popular:2026" });
    expect(url()).toBe("/api/search?query=dune&type=series&cursor=next&addon=alpha&catalogType=series&catalogId=popular%3A2026");
  });

  it("omits unused search scope parameters", async () => {
    fetchMock.mockResolvedValue(json({ items: [], cursor: "", hasMore: false, sources: 0 }));
    await api.search("dune");
    expect(url()).toBe("/api/search?query=dune");
  });

  it("asks the merged favourites list with the chosen filter and page", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({ items: [], total: 0, pending: false })));
    await api.favoritesList({ filter: "movies", skip: 60, limit: 60 });
    expect(url(0)).toBe("/api/favorites?filter=movies&skip=60&limit=60");
    await api.favoritesList();
    expect(url(1)).toBe("/api/favorites?limit=60");
    await api.favoritesList({ filter: "all", limit: 20 });
    expect(url(2)).toBe("/api/favorites?limit=20");
  });
});

describe("queueing a download", () => {
  it("joins a click repeated while the first is being answered, and asks again afterwards", async () => {
    const answers: Array<(value: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answers.push(resolve); }));
    const source = { sourceId: "a" } as Parameters<typeof api.download>[1];
    const other = { sourceId: "b" } as Parameters<typeof api.download>[1];
    const both = Promise.all([api.download("Film", source), api.download("Film", source)]);
    const different = api.download("Film", other);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    answers[0](json({ id: "1" }));
    answers[1](json({ id: "2" }));
    expect((await both).map((job) => job.id)).toEqual(["1", "1"]);
    expect((await different).id).toBe("2");

    const failed = api.download("Film", source);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    answers[2](json({ error: "No." }, 400));
    await expect(failed).rejects.toBeInstanceOf(ApiError);
    const again = api.download("Film", source);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    answers[3](json({ id: "4" }));
    expect((await again).id).toBe("4");
  });

  it("sends one queue action for a double click and keeps different actions apart", async () => {
    const answers: Array<(value: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answers.push(resolve); }));
    const calls = [api.downloadAction("1", "retry"), api.downloadAction("1", "retry"), api.downloadAction("1", "pause"), api.downloadAction("2", "retry")];
    expect(fetchMock.mock.calls.map((call) => call[0])).toEqual(["/api/downloads/1/retry", "/api/downloads/1/pause", "/api/downloads/2/retry"]);
    for (const answer of answers) answer(new Response(null, { status: 204 }));
    await Promise.all(calls);
  });
});

describe("opaque media contracts", () => {
  it("sends only the source ID for inspection and downloads", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(json({})));
    const stream = { sourceId: "opaque", kind: "remote" as const, playable: true, title: "Movie" };
    await api.inspect(stream);
    await api.download("Movie", stream);
    await api.prepareDeviceDownload({ stream, path: "old-input" });
    expect(JSON.parse(String(optionsOf(0).body))).toEqual({ sourceId: "opaque" });
    expect(JSON.parse(String(optionsOf(1).body))).toEqual({ title: "Movie", sourceId: "opaque" });
    expect(JSON.parse(String(optionsOf(2).body))).toEqual({ sourceId: "opaque" });
  });
});

describe("settings", () => {
  it("sends a Real-Debrid token without putting it on the query string", async () => {
    fetchMock.mockResolvedValue(json({ realDebridConfigured: true }));
    await api.updateSettings({ realDebridToken: "rd-secret" });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/settings");
    expect(JSON.parse(String(optionsOf().body))).toEqual({ realDebridToken: "rd-secret" });
  });
});

describe("views", () => {
  it("patches the stored browsing chrome without putting it on the query string", async () => {
    fetchMock.mockResolvedValue(json({ libraries: {}, extras: {}, downloads: {} }));
    await api.updateViews({ libraries: { lib_0000000a: { sort: "size", order: "desc", favoritesOnly: true, groupSeries: true, view: "list" } } });
    expect(fetchMock.mock.calls[0][0]).toBe("/api/views");
    expect(optionsOf().method).toBe("PATCH");
    expect(JSON.parse(String(optionsOf().body))).toEqual({
      libraries: { lib_0000000a: { sort: "size", order: "desc", favoritesOnly: true, groupSeries: true, view: "list" } },
    });
  });
});

describe("describeError", () => {
  it("never turns a child refusal into visible text", () => {
    expect(describeError(new ChildRefusedError())).toBe("");
  });

  it("translates a failure the server tagged with a key", async () => {
    fetchMock.mockResolvedValue(json({ error: "The addon was not found.", messageKey: "err.addonNotFound" }, 400));
    const error = await api.addons().catch((value) => value);
    expect(describeError(error)).toBe("The addon was not found.");
  });

  it("translates a restricted-mode 403", async () => {
    fetchMock.mockResolvedValue(json({ error: "This instance is in restricted mode.", messageKey: "err.restricted" }, 403));
    const error = await api.exportSettings().catch((value) => value);
    expect(error).toMatchObject({ status: 403, messageKey: "err.restricted" });
    expect(describeError(error)).toBe("This instance is in restricted mode.");
  });

  it("falls back to the server's own text for a key it does not know", async () => {
    fetchMock.mockResolvedValue(json({ error: "Something new broke.", messageKey: "err.notShippedYet" }, 400));
    const error = await api.addons().catch((value) => value);
    expect(describeError(error)).toBe("Something new broke.");
  });

  it("fills the values the server sent along", async () => {
    fetchMock.mockResolvedValue(json({ error: "Too many failed attempts. Try again in 30 s.", messageKey: "err.tooManyAttempts", vars: { seconds: 30 } }, 429));
    const error = await api.addons().catch((value) => value);
    expect(describeError(error)).toBe("Too many failed attempts. Try again in 30 s.");
  });
});

describe("request deadlines with a caller signal", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // Stands in for a request that never resolves, and that rejects with the signal's own
  // reason the moment it aborts -- exactly what a real fetch does.
  const hangingFetch = () => fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) { reject(signal.reason); return; }
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));

  it("keeps the deadline when a caller passes a signal", async () => {
    hangingFetch();
    const caller = new AbortController();
    const settled = api.search("dune", { signal: caller.signal }).catch((error) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await settled;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 408, code: "REQUEST_TIMEOUT" });
  });

  it("rethrows a caller abort as an AbortError", async () => {
    hangingFetch();
    const caller = new AbortController();
    const settled = api.search("dune", { signal: caller.signal }).catch((error) => error);
    caller.abort();
    const error = await settled;
    expect(error).toMatchObject({ name: "AbortError" });
  });

  it("passes the signal to search without putting it on the query string", async () => {
    hangingFetch();
    const caller = new AbortController();
    const settled = api.search("dune", { signal: caller.signal }).catch((error) => error);
    const passed = optionsOf().signal as AbortSignal;
    expect(passed.aborted).toBe(false);
    caller.abort();
    await settled;
    expect(passed.aborted).toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toBe("/api/search?query=dune");
  });
});

describe("logDownloadUrl", () => {
  it("downloads the whole log when nothing is filtered", () => {
    expect(logDownloadUrl()).toBe("/api/logs");
    expect(logDownloadUrl({ tail: 0, level: "", hours: 0, search: "" })).toBe("/api/logs");
  });

  it("carries what the viewer is looking at, so the file matches the screen", () => {
    expect(logDownloadUrl({ tail: 500, level: "WARN", hours: 24, search: "seek" }))
      .toBe("/api/logs?tail=500&level=WARN&hours=24&q=seek");
  });

  it("escapes a search that would otherwise break the address", () => {
    expect(logDownloadUrl({ search: "a&b c" })).toBe("/api/logs?q=a%26b%20c");
  });
});

describe("subtitleUrl", () => {
  it("names the language the track is shown under, so a legacy file is read in its code page", () => {
    expect(subtitleUrl("abc")).toBe("/api/subtitle/abc");
    expect(subtitleUrl("abc", 120, 0.25, "cs")).toBe("/api/subtitle/abc?offset=120.000&delay=0.25&lang=cs");
    expect(subtitleUrl("abc", 0, 0, "pt-BR")).toBe("/api/subtitle/abc?lang=pt-BR");
  });

  it("adds only a non-zero automatic shift and a non-default stretch", () => {
    expect(subtitleUrl("abc", 120, 0.25, "cs", 0, 1)).toBe("/api/subtitle/abc?offset=120.000&delay=0.25&lang=cs");
    expect(subtitleUrl("abc", 0, 0, "", 1.24, 1.001)).toBe("/api/subtitle/abc?sync=1.24&stretch=1.001000");
    expect(subtitleUrl("abc", 0, 0, "", -1.245, 0.9995)).toBe("/api/subtitle/abc?sync=-1.25&stretch=0.999500");
  });
});

describe("subtitleSync", () => {
  it("posts the resolved subtitle request and outlasts the 90 second server deadline", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }));
      const body = { subtitleId: "resolved-1", lang: "en", audioTrack: 1, label: "Addon · EN" };
      let settled: unknown;
      const pending = api.subtitleSync("sess1", body, new AbortController().signal).then(
        () => undefined,
        (error: unknown) => { settled = error; },
      );

      expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/playback/sess1/subtitle-sync");
      expect(optionsOf().method).toBe("POST");
      expect(optionsOf().body).toBe(JSON.stringify(body));
      expect(optionsOf().signal).toBeInstanceOf(AbortSignal);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(74_999);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled).toBeInstanceOf(ApiError);
      expect(settled).toMatchObject({ status: 408, code: "REQUEST_TIMEOUT" });
    } finally {
      vi.useRealTimers();
    }
  });
});
