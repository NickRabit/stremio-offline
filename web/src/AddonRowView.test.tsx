import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api } from "./api";
import { AddonRowView } from "./AddonRowView";
import { setLocale, t } from "./i18n";
import type { Meta, TitleRow } from "./types";

class RecordingIntersectionObserver {
  static instances: RecordingIntersectionObserver[] = [];

  readonly root: Element | Document | null;
  readonly rootMargin: string;
  readonly elements = new Set<Element>();

  constructor(readonly callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.root = options?.root ?? null;
    this.rootMargin = options?.rootMargin ?? "0px";
    RecordingIntersectionObserver.instances.push(this);
  }

  observe(element: Element) { this.elements.add(element); }
  unobserve(element: Element) { this.elements.delete(element); }
  disconnect() { this.elements.clear(); }
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

const row: TitleRow = {
  kind: "studio",
  name: "Example Studio",
  items: [],
  more: {
    addon: "example-addon",
    type: "movie",
    catalog: "studio",
    extra: { studio: "example" },
  },
};

const meta = (id: string, name: string, posterShape = "landscape"): Meta => ({
  type: "movie",
  id,
  name,
  poster: `/${id}.jpg`,
  releaseInfo: "2024",
  posterShape,
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  RecordingIntersectionObserver.instances = [];
  vi.stubGlobal("IntersectionObserver", RecordingIntersectionObserver);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = (value: TitleRow = row, currentTitle?: { type: "movie"; id: string }, initialScroll?: number) => {
  act(() => {
    root.render(<AddonRowView row={value} currentTitle={currentTitle} initialScroll={initialScroll} onBack={vi.fn()} onOpenTitle={vi.fn()}/>);
  });
};

const mount = async (value: TitleRow = row, currentTitle?: { type: "movie"; id: string }) => {
  render(value, currentTitle);
  await vi.waitFor(() => expect(api.catalogPage).toHaveBeenCalled());
};

/** The observer follows the render that shows the cards, so on a busy machine it can come later. */
const watching = () => vi.waitFor(() => {
  const observer = RecordingIntersectionObserver.instances.at(-1);
  if (!observer?.elements.size) throw new Error("nothing is observed yet");
  return observer;
});
const trigger = async (given?: RecordingIntersectionObserver) => {
  const observer = given ?? await watching();
  await act(async () => {
    observer.callback([{ isIntersecting: true } as IntersectionObserverEntry], observer as unknown as IntersectionObserver);
    await Promise.resolve();
  });
};

describe("AddonRowView", () => {
  it("leads back through the detail's breadcrumb bar, naming the title it came from", async () => {
    vi.spyOn(api, "catalogPage").mockResolvedValue([meta("first", "First")]);
    const onBack = vi.fn();
    act(() => {
      root.render(<AddonRowView row={row} sourceName="Source title" onBack={onBack} onOpenTitle={vi.fn()}/>);
    });
    const crumbs = host.querySelector(".browse-head nav.crumbs")!;
    expect(crumbs).not.toBeNull();
    expect(host.querySelector(".search-return")).toBeNull();
    const buttons = [...crumbs.querySelectorAll("button")];
    expect(buttons.map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["Back", "Source title", "Studio: Example Studio"]);
    expect(buttons[2]!.disabled).toBe(true);
    act(() => buttons[0]!.click());
    act(() => buttons[1]!.click());
    expect(onBack).toHaveBeenCalledTimes(2);
  });

  it("pages with skip and stops on an empty page", async () => {
    const page = vi.spyOn(api, "catalogPage")
      .mockResolvedValueOnce([meta("first", "First"), meta("second", "Second")])
      .mockResolvedValueOnce([meta("third", "Third")])
      .mockResolvedValueOnce([]);
    await mount();
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(2));
    expect(page.mock.calls[0]?.slice(0, 5)).toEqual(["example-addon", "movie", "studio", { studio: "example" }, 0]);
    expect(host.querySelector(".addon-row-grid")!.classList.contains("related-landscape")).toBe(true);

    await trigger();
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(3));
    expect(page.mock.calls[1]?.slice(0, 5)).toEqual(["example-addon", "movie", "studio", { studio: "example" }, 2]);

    await trigger();
    await vi.waitFor(() => expect(page).toHaveBeenCalledTimes(3));
    expect(page.mock.calls[2]?.slice(0, 5)).toEqual(["example-addon", "movie", "studio", { studio: "example" }, 3]);
    expect(host.querySelector(".addon-row-sentinel")).toBeNull();
    expect(page).toHaveBeenCalledTimes(3);
  });

  it("shows the related heading and pages with the related extra", async () => {
    const relatedRow: TitleRow = {
      kind: "related",
      name: "",
      items: [],
      more: {
        addon: "example-addon",
        type: "movie",
        catalog: "example-related",
        extra: { related: "example-title" },
      },
    };
    const page = vi.spyOn(api, "catalogPage")
      .mockResolvedValueOnce([meta("first", "First"), meta("second", "Second")])
      .mockResolvedValueOnce([meta("third", "Third")]);
    await mount(relatedRow);
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(2));
    expect(host.querySelector("h3")?.textContent).toBe(t("detail.related"));
    expect(page.mock.calls[0]?.slice(0, 5)).toEqual([
      "example-addon", "movie", "example-related", { related: "example-title" }, 0,
    ]);

    await trigger();
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(3));
    expect(page.mock.calls[1]?.slice(0, 5)).toEqual([
      "example-addon", "movie", "example-related", { related: "example-title" }, 2,
    ]);
  });

  it("stops when a page adds nothing new", async () => {
    const page = vi.spyOn(api, "catalogPage")
      .mockResolvedValueOnce([meta("first", "First"), meta("second", "Second")])
      .mockResolvedValueOnce([meta("second", "Second"), meta("first", "First")]);
    await mount();
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(2));
    await trigger();
    await vi.waitFor(() => expect(page).toHaveBeenCalledTimes(2));
    expect(host.querySelector(".addon-row-sentinel")).toBeNull();
    expect(host.querySelectorAll(".poster-card")).toHaveLength(2);
  });

  it("restores loaded pages and scroll without another request", async () => {
    const page = vi.spyOn(api, "catalogPage")
      .mockResolvedValueOnce([meta("first", "First"), meta("second", "Second")])
      .mockResolvedValueOnce([meta("third", "Third"), meta("fourth", "Fourth")]);
    await mount();
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(2));
    await trigger();
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(4));
    expect(page).toHaveBeenCalledTimes(2);

    act(() => { root.render(<></>); });
    render(row, undefined, 240);
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(4));
    await vi.waitFor(() => expect(host.querySelector<HTMLElement>(".addon-row-view")!.scrollTop).toBe(240));
    expect(page).toHaveBeenCalledTimes(2);
  });

  it("asks for a failed later page again after Back restores the grid", async () => {
    const page = vi.spyOn(api, "catalogPage")
      .mockResolvedValueOnce([meta("first", "First"), meta("second", "Second")])
      .mockRejectedValueOnce(new Error("failed"))
      .mockResolvedValueOnce([meta("third", "Third")]);
    await mount();
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(2));
    await trigger();
    await vi.waitFor(() => expect(page).toHaveBeenCalledTimes(2));

    act(() => { root.render(<></>); });
    render(row, undefined, 120);
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(2));
    expect(host.querySelector(".addon-row-sentinel")).not.toBeNull();
    await trigger();
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(3));
    expect(page.mock.calls.map((call) => call[4])).toEqual([0, 2, 2]);
  });

  it("starts from page zero when opened without an initial scroll", async () => {
    const page = vi.spyOn(api, "catalogPage")
      .mockResolvedValueOnce([meta("first", "First")])
      .mockResolvedValueOnce([meta("second", "Second")]);
    await mount();
    await vi.waitFor(() => expect(host.querySelector(".poster-card strong")?.textContent).toBe("First"));

    act(() => { root.render(<></>); });
    render(row);
    await vi.waitFor(() => expect(host.querySelector(".poster-card strong")?.textContent).toBe("Second"));
    expect(page.mock.calls.map((call) => call[4])).toEqual([0, 0]);
  });

  it("shows the failure text on the first page and retries it", async () => {
    const page = vi.spyOn(api, "catalogPage")
      .mockRejectedValueOnce(new Error("failed"))
      .mockResolvedValueOnce([meta("first", "First")]);
    await mount();
    await vi.waitFor(() => expect(host.textContent).toContain(t("detail.row.failed")));
    const retry = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === t("common.retry"))!;
    await act(async () => { retry.click(); });
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(1));
    expect(page.mock.calls.map((call) => call[4])).toEqual([0, 0]);
  });

  it("shows the empty text for an empty first page", async () => {
    vi.spyOn(api, "catalogPage").mockResolvedValue([]);
    await mount();
    await vi.waitFor(() => expect(host.textContent).toContain(t("detail.row.empty")));
    expect(host.querySelector(".poster-grid")).toBeNull();
  });

  it("drops the source title and keeps at most one copy of each result", async () => {
    vi.spyOn(api, "catalogPage")
      .mockResolvedValueOnce([meta("source", "Source"), meta("first", "First"), meta("first", "First again")])
      .mockResolvedValueOnce([meta("first", "First again")]);
    await mount(row, { type: "movie", id: "source" });
    await vi.waitFor(() => expect(host.querySelectorAll(".poster-card")).toHaveLength(1));
    expect(host.querySelector(".poster-card strong")?.textContent).toBe("First");
    await trigger();
    expect(host.querySelector(".addon-row-sentinel")).toBeNull();
  });
});
