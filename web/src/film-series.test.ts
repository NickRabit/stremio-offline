import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChildModeProvider } from "./child-mode";
import { clearFilmSeriesCache, refreshFilmSeries, setFilmSeriesClock, useFilmSeries } from "./film-series";
import { setLocale } from "./i18n";
import type { FilmSeries } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

const answer = (name: string): { series: FilmSeries } => ({
  series: {
    tmdbId: 100,
    name,
    parts: [
      { tmdbId: 1, id: "tt1", name: "First", released: true, current: true, available: ["local"], watched: false },
      { tmdbId: 2, id: "tt2", name: "Second", released: true, current: false, available: [], watched: false },
    ],
  },
});

let root: Root;
let host: HTMLDivElement;
const calls: string[] = [];
const pending = new Map<string, ReturnType<typeof deferred<Response>>>();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  clearFilmSeriesCache();
  calls.length = 0;
  pending.clear();
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    calls.push(`${url.pathname}${url.search}`);
    const gate = pending.get(url.pathname);
    if (gate) return gate.promise;
    const id = decodeURIComponent(url.pathname.split("/")[4] ?? "");
    return Promise.resolve(json(answer(id)));
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setFilmSeriesClock(() => Date.now());
  setLocale("en");
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });

function Harness({ type, id }: { type?: string; id?: string }) {
  const value = useFilmSeries(type, id);
  return createElement("output", null, value?.name ?? "");
}

function ConcurrentHarness() {
  const first = useFilmSeries("movie", "tt1");
  const second = useFilmSeries("movie", "tt1");
  return createElement("output", null, `${first?.name ?? ""}:${second?.name ?? ""}`);
}

const output = () => host.querySelector("output")!.textContent;

const render = async (type?: string, id?: string) => {
  await act(async () => { root.render(createElement(Harness, { type, id })); });
  await flush();
};

describe("useFilmSeries", () => {
  it("shares one request between concurrent hooks", async () => {
    const gate = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      calls.push(`${url.pathname}${url.search}`);
      return gate.promise;
    }));
    await act(async () => { root.render(createElement(ConcurrentHarness)); });
    expect(calls).toEqual(["/api/meta/movie/tt1/film-series?language=en"]);
    await act(async () => { gate.resolve(json(answer("Shared"))); });
    await flush();
    expect(output()).toBe("Shared:Shared");
  });

  it("asks nothing for a series or for a child", async () => {
    await render("series", "tt1");
    await act(async () => {
      root.render(createElement(ChildModeProvider, {
        child: true,
        catalogue: true,
        children: createElement(Harness, { type: "movie", id: "tt1" }),
      }));
    });
    await flush();
    expect(calls).toEqual([]);
    expect(output()).toBe("");
  });

  it("asks again when the queue changed and keeps the row drawn meanwhile", async () => {
    await render("movie", "tt1");
    expect(output()).toBe("tt1");
    const gate = deferred<Response>();
    pending.set("/api/meta/movie/tt1/film-series", gate);
    await act(async () => { refreshFilmSeries(); });
    expect(calls).toHaveLength(2);
    expect(output()).toBe("tt1");
    await act(async () => { gate.resolve(json(answer("Fresh"))); });
    await flush();
    expect(output()).toBe("Fresh");
  });

  it("keeps the row when the cache was cleared and the refresh fails", async () => {
    await render("movie", "tt1");
    const gate = deferred<Response>();
    pending.set("/api/meta/movie/tt1/film-series", gate);
    clearFilmSeriesCache();
    await act(async () => { refreshFilmSeries(); });
    await act(async () => { gate.resolve(json({ error: "down" }, 503)); });
    await flush();
    expect(output()).toBe("tt1");
  });

  it("drops an answer that was on its way before the queue changed", async () => {
    const early = deferred<Response>();
    pending.set("/api/meta/movie/tt1/film-series", early);
    await act(async () => { root.render(createElement(Harness, { type: "movie", id: "tt1" })); });
    const late = deferred<Response>();
    pending.set("/api/meta/movie/tt1/film-series", late);
    await act(async () => { refreshFilmSeries(); });
    await act(async () => { late.resolve(json(answer("New"))); });
    await flush();
    await act(async () => { early.resolve(json(answer("Old"))); });
    await flush();
    expect(output()).toBe("New");
  });

  it("does not cache a failure", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      calls.push(new URL(String(input), "http://localhost").pathname);
      return Promise.resolve(json({ error: "no" }, 500));
    }));
    await render("movie", "tt1");
    expect(output()).toBe("");
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    calls.length = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      calls.push(new URL(String(input), "http://localhost").pathname);
      return Promise.resolve(json(answer("Fresh")));
    }));
    await render("movie", "tt1");
    expect(calls).toEqual(["/api/meta/movie/tt1/film-series"]);
    expect(output()).toBe("Fresh");
  });

  it("ignores a stale reply for a replaced title", async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      calls.push(url.pathname);
      return url.pathname.endsWith("/tt1/film-series") ? first.promise : second.promise;
    }));
    await render("movie", "tt1");
    await render("movie", "tt2");
    await act(async () => { first.resolve(json(answer("Late"))); });
    await flush();
    expect(output()).toBe("");
    await act(async () => { second.resolve(json(answer("Current"))); });
    await flush();
    expect(output()).toBe("Current");
  });

  it("draws the cached answer at once and replaces it with a fresh one on every opening", async () => {
    // A film finished (or history cleared) after the first opening must show on the next one
    // without reloading the page.
    let watched = false;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      calls.push(new URL(String(input), "http://localhost").pathname);
      const body = answer("Series");
      body.series.parts[1]!.watched = watched;
      return Promise.resolve(json(body));
    }));
    function WatchedHarness() {
      const value = useFilmSeries("movie", "tt1");
      return createElement("output", null, value ? String(value.parts[1]!.watched) : "");
    }
    const open = async () => {
      await act(async () => { root.unmount(); });
      root = createRoot(host);
      await act(async () => { root.render(createElement(WatchedHarness)); });
    };
    await open();
    await flush();
    expect(output()).toBe("false");

    watched = true;
    const gate = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      calls.push(new URL(String(input), "http://localhost").pathname);
      return gate.promise;
    }));
    await open();
    expect(output()).toBe("false"); // the cached answer, drawn before the refresh lands
    const body = answer("Series");
    body.series.parts[1]!.watched = true;
    await act(async () => { gate.resolve(json(body)); });
    await flush();
    expect(output()).toBe("true");

    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ error: "no" }, 500))));
    await open();
    await flush();
    expect(output()).toBe("true"); // a failed refresh keeps what was shown
    expect(calls).toHaveLength(2);
  });

  it("forgets the cached answer after one hour", async () => {
    let clock = 1_000_000;
    setFilmSeriesClock(() => clock);
    await render("movie", "tt1");
    clock += 60 * 60 * 1000;
    const gate = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => gate.promise));
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await act(async () => { root.render(createElement(Harness, { type: "movie", id: "tt1" })); });
    expect(output()).toBe("");
  });
});
