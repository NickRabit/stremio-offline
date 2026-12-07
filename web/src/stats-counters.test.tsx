import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DiagnosticsCounters } from "./stats-counters";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";
import type { StatsSummary } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const summary = (overrides: Partial<StatsSummary> = {}): StatsSummary => ({
  hour: { bytes: 0, count: 0 },
  day: { bytes: 0, count: 0 },
  week: { bytes: 0, count: 0 },
  month: { bytes: 0, count: 0 },
  total: { bytes: 0, count: 0 },
  step: "hour",
  points: [],
  providers: [],
  addons: [],
  sources: [],
  byProvider: [],
  byAddon: [],
  bySource: [],
  ...overrides,
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = async (onError = vi.fn()) => {
  await act(async () => {
    root.render(<DiagnosticsCounters onError={onError}/>);
    for (let index = 0; index < 6; index += 1) await Promise.resolve();
  });
};

it("renders neither counter panel when the server sends neither", async () => {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json(summary()))));
  await render();
  expect(host.innerHTML).toBe("");
});

it("keeps the card and says the read failed when the counters cannot load", async () => {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ error: "failure" }, 500))));
  const onError = vi.fn();
  await render(onError);

  expect(host.textContent).toContain(en["diag.countersTitle"]);
  expect(host.textContent).toContain(en["stats.loadFailed"]);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("renders only the counter panel the server sent", async () => {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json(summary({
    images: {
      remote: { memory: 1, disk: 2, upstream: 3 },
      library: { memory: 0, disk: 0, upstream: 0 },
      catalog: { memory: 0, disk: 0, upstream: 0 },
      home: { memory: 0, disk: 0, upstream: 0 },
    },
  })))));
  await render();

  expect(host.textContent).toContain(en["stats.images.title"]);
  expect(host.textContent).not.toContain(en["stats.provider.title"]);
});
