import { describe, expect, it } from "vitest";
import { HOME_ROWS, emptyHomeRows, homeAllRowsEmpty, homeCatalogShelves, homeReducer, homeRowsFor, isHomeOrderRow } from "./home-state";
import { homeCatalogRowId, type HomeCard, type HomeResponse, type HomeRow, type HomeRowId } from "../../server/src/home";
import type { Addon } from "./types";

const card = (key: string): HomeCard => ({
  kind: "resume-file", key, title: key, path: `lib_00000000/${key}.mkv`,
  progress: { position: 1, duration: 10 }, updatedAt: "2026-01-01T00:00:00.000Z", forgetKeys: [key],
});
const ok = (items: HomeCard[], over: Partial<HomeRow> = {}): HomeRow => ({ status: "ok", items, hasMore: false, ...over });
const response = (rows: HomeResponse["rows"]): HomeResponse => ({ generatedAt: "2026-01-01T00:00:00.000Z", order: [], rows });
const answer = (over: Partial<Record<HomeRowId, HomeRow>> = {}): HomeResponse => response({
  resume: ok([]), episodes: ok([]), completed: ok([]), recent: ok([]), tonight: ok([]), because: ok([]), favorites: ok([]), confirm: ok([]), ...over,
});
const ALL = HOME_ROWS;

describe("HOME_ROWS", () => {
  it("knows every server row, in page order", () => {
    expect([...HOME_ROWS]).toEqual(["resume", "favorites", "tonight", "because", "episodes", "completed", "recent", "confirm"]);
  });

  it("asks an administrator for all rows and an ordinary account for the rows it may see", () => {
    expect([...homeRowsFor(true)]).toEqual([...HOME_ROWS]);
    expect([...homeRowsFor(false)]).toEqual(["resume", "favorites", "tonight", "because", "episodes", "completed", "recent"]);
    expect(homeRowsFor(false)).not.toContain("confirm");
  });
});

describe("homeCatalogShelves", () => {
  it("leaves out a catalogue that needs a named extra", () => {
    const addon: Addon = {
      key: "example",
      role: "catalog",
      enabled: true,
      globalSearch: true,
      manifest: {
        id: "org.example",
        name: "Example Addon",
        version: "1.0.0",
        catalogs: [
          { id: "top", type: "movie", name: "Top" },
          { id: "studio", type: "movie", name: "Studio", extra: [{ name: "studio", isRequired: true }] },
        ],
      },
    };
    expect(homeCatalogShelves([addon]).map((shelf) => shelf.id)).toEqual([
      homeCatalogRowId("example", "movie", "top"),
    ]);
  });
});

describe("isHomeOrderRow", () => {
  it("recognises list and filter rows named only by the server", () => {
    expect(isHomeOrderRow("list:lst_aaaaaaaaaaaa")).toBe(true);
    expect(isHomeOrderRow("filter:aaaaaaaaaaaa")).toBe(true);
    expect(isHomeOrderRow("resume")).toBe(false);
    expect(isHomeOrderRow(homeCatalogRowId("cinemeta", "movie", "top"))).toBe(false);
  });
});

describe("homeReducer", () => {
  it("fills each row from the first load", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ALL, request: 1 });
    expect(state.resume?.status).toBe("loading");
    expect(state.episodes?.items).toEqual([]);
    expect(state.recent?.status).toBe("loading");

    state = homeReducer(state, { type: "answer", rows: ALL, request: 1, response: answer({ resume: ok([card("a")]), favorites: ok([card("b")]) }) });
    expect(state.resume).toMatchObject({ status: "ok" });
    expect(state.resume?.items.map((item) => item.key)).toEqual(["a"]);
    expect(state.episodes?.status).toBe("ok");
    expect(state.favorites?.items.map((item) => item.key)).toEqual(["b"]);
  });

  it("keeps a row's cards while a later request is in flight", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ["resume"], request: 1 });
    state = homeReducer(state, { type: "answer", rows: ["resume"], request: 1, response: response({ resume: ok([card("a")]) }) });
    state = homeReducer(state, { type: "begin", rows: ["resume"], request: 2 });
    expect(state.resume?.status).toBe("loading");
    expect(state.resume?.items.map((item) => item.key)).toEqual(["a"]);
  });

  it("remembers that a row answered, so its refresh is told apart from a first load", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ["resume"], request: 1 });
    expect(state.resume?.settled).toBe(false);
    state = homeReducer(state, { type: "answer", rows: ["resume"], request: 1, response: response({ resume: ok([]) }) });
    state = homeReducer(state, { type: "begin", rows: ["resume"], request: 2 });
    expect(state.resume).toMatchObject({ status: "loading", items: [], settled: true });
  });

  it("ignores an answer whose request a newer one superseded", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ["resume"], request: 1 });
    state = homeReducer(state, { type: "begin", rows: ["resume"], request: 2 });
    state = homeReducer(state, { type: "answer", rows: ["resume"], request: 1, response: response({ resume: ok([card("stale")]) }) });
    expect(state.resume?.status).toBe("loading");
    expect(state.resume?.items).toEqual([]);
  });

  it("does not clear the other rows when one row fails", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ALL, request: 1 });
    state = homeReducer(state, { type: "answer", rows: ALL, request: 1, response: answer({
      resume: ok([card("a")]),
      completed: { status: "error", error: { error: "boom" }, items: [], hasMore: false },
      favorites: ok([card("b")]),
    }) });
    expect(state.resume?.items.map((item) => item.key)).toEqual(["a"]);
    expect(state.favorites?.items.map((item) => item.key)).toEqual(["b"]);
    expect(state.completed).toMatchObject({ status: "error", items: [] });
  });

  it("retries a single row without touching the others", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ALL, request: 1 });
    state = homeReducer(state, { type: "fail", rows: ALL, request: 1 });
    state = homeReducer(state, { type: "begin", rows: ["completed"], request: 2 });
    expect(state.completed?.status).toBe("loading");
    expect(state.resume?.status).toBe("error");
    expect(state.favorites?.status).toBe("error");
    state = homeReducer(state, { type: "answer", rows: ["completed"], request: 2, response: response({ completed: ok([card("c")]) }) });
    expect(state.completed?.status).toBe("ok");
    expect(state.resume?.status).toBe("error");
  });

  it("carries a partial row through", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ["resume"], request: 1 });
    state = homeReducer(state, { type: "answer", rows: ["resume"], request: 1, response: response({ resume: ok([card("a")], { partial: true }) }) });
    expect(state.resume).toMatchObject({ status: "ok", partial: true });
  });

  it("keeps the exact count a row reports", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ["confirm"], request: 1 });
    state = homeReducer(state, { type: "answer", rows: ["confirm"], request: 1, response: response({ confirm: ok([card("a")], { total: 7 }) }) });
    expect(state.confirm).toMatchObject({ status: "ok", total: 7 });
  });

  it("keeps the because source name through an answer and a refresh", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ["because"], request: 1 });
    state = homeReducer(state, { type: "answer", rows: ["because"], request: 1, response: response({ because: ok([], { title: "Dune" }) }) });
    expect(state.because?.title).toBe("Dune");
    state = homeReducer(state, { type: "begin", rows: ["because"], request: 2 });
    expect(state.because?.title).toBe("Dune");
  });

  it("touches only the Tonight row when that row is re-requested with a shuffle seed", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ALL, request: 1 });
    state = homeReducer(state, { type: "answer", rows: ALL, request: 1, response: answer({ resume: ok([card("b")]), tonight: ok([card("a")]) }) });

    state = homeReducer(state, { type: "begin", rows: ["tonight"], request: 2 });
    expect(state.tonight?.status).toBe("loading");
    expect(state.tonight?.items.map((item) => item.key)).toEqual(["a"]);
    expect(state.resume?.status).toBe("ok");
    expect(state.episodes?.status).toBe("ok");
    expect(state.confirm?.status).toBe("ok");

    state = homeReducer(state, { type: "answer", rows: ["tonight"], request: 2, response: response({ tonight: ok([card("c")]) }) });
    expect(state.tonight?.items.map((item) => item.key)).toEqual(["c"]);
    expect(state.resume?.items.map((item) => item.key)).toEqual(["b"]);
  });

  it("discards everything on reset", () => {
    let state = homeReducer(emptyHomeRows(), { type: "begin", rows: ALL, request: 1 });
    state = homeReducer(state, { type: "answer", rows: ALL, request: 1, response: answer({ resume: ok([card("a")]) }) });
    expect(homeReducer(state, { type: "reset" })).toEqual({});
  });
});

describe("homeAllRowsEmpty", () => {
  const loaded = (rows: readonly HomeRowId[]) => homeReducer(
    homeReducer(emptyHomeRows(), { type: "begin", rows, request: 1 }),
    { type: "answer", rows, request: 1, response: answer() },
  );

  it("is true for an administrator only when every offered row answered and is empty", () => {
    expect(homeAllRowsEmpty(loaded(homeRowsFor(true)), homeRowsFor(true))).toBe(true);
  });

  it("does not wait for the administrator-only row an ordinary account never asks for", () => {
    const state = loaded(homeRowsFor(false));
    expect(state.confirm).toBeUndefined();
    expect(homeAllRowsEmpty(state, homeRowsFor(false))).toBe(true);
    expect(homeAllRowsEmpty(state, homeRowsFor(true))).toBe(false);
  });

  it("is false while an asked row is loading, failed, or holds a card", () => {
    const asked = homeRowsFor(false);
    const answered = loaded(asked);
    expect(homeAllRowsEmpty(homeReducer(answered, { type: "begin", rows: ["favorites"], request: 2 }), asked), "loading").toBe(false);
    expect(homeAllRowsEmpty(homeReducer(answered, { type: "fail", rows: ["resume"], request: 1 }), asked), "failed").toBe(false);
    const held = homeReducer(answered, { type: "answer", rows: ["tonight"], request: 1, response: answer({ tonight: ok([card("a")]) }) });
    expect(homeAllRowsEmpty(held, asked), "a card").toBe(false);
    expect(homeAllRowsEmpty(emptyHomeRows(), asked), "nothing answered yet").toBe(false);
  });
});

describe("a refresh that did not bring the row", () => {
  const drawn = (items: HomeCard[]) => homeReducer(homeReducer(emptyHomeRows(), { type: "begin", rows: ["resume"], request: 1 }),
    { type: "answer", rows: ["resume"], request: 1, response: answer({ resume: ok(items) }) });
  const failed = (items: HomeCard[]) => homeReducer(homeReducer(drawn(items), { type: "begin", rows: ["resume"], request: 2 }),
    { type: "fail", rows: ["resume"], request: 2 });
  const remote: HomeCard = {
    kind: "remote", key: "remote:1", title: "Remote", provider: "plex", libraryId: "rlib", libraryName: "Plex",
    itemId: "i1", itemType: "movie", updatedAt: "2026-01-01T00:00:00.000Z",
  };

  it("hides what only a media server confirmed, as the stored Home does", () => {
    expect(failed([card("a"), remote]).resume).toMatchObject({ status: "error", items: [card("a")], settled: true });
    expect(failed([remote]).resume).toMatchObject({ status: "error", items: [], settled: false });
  });

  it("takes a row the server no longer lists for empty, not for failed", () => {
    const state = homeReducer(homeReducer(emptyHomeRows(), { type: "begin", rows: ["list:lst_1"], request: 1 }),
      { type: "answer", rows: ["list:lst_1"], request: 1, response: { ...response({}), order: [{ id: "resume" }] } });
    expect(state["list:lst_1"]).toMatchObject({ status: "ok", items: [], settled: true });
    const allHidden = homeReducer(drawn([card("a")]), { type: "begin", rows: ["resume"], request: 2 });
    expect(homeReducer(allHidden, { type: "answer", rows: ["resume"], request: 2, response: response({}) }).resume)
      .toMatchObject({ status: "ok", items: [] });
    const listed = homeReducer(homeReducer(emptyHomeRows(), { type: "begin", rows: ["list:lst_1"], request: 1 }),
      { type: "answer", rows: ["list:lst_1"], request: 1, response: { ...response({}), order: [{ id: "list:lst_1" }] } });
    expect(listed["list:lst_1"]?.status).toBe("error");
  });
});
