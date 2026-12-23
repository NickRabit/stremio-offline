import { expect, test, type Page, type Route } from "@playwright/test";
import { goToView } from "./nav";
import { resetViews } from "./library-tools";

const libraryId = "lib_0000000a";
const seriesId = 100;
const firstPart = "Part One.mkv";
const secondPart = "Part Two.mkv";
const unrelated = "Aardvark.mkv";

const library = (type: "movie" | "series", id = libraryId, name = "Films") => ({
  id, name, type, root: `/${id}`, enabled: true, order: 0,
  addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: false, autoScanMetadata: true,
  unreachable: false, readOnly: false, writable: true, defaultMovie: true, defaultSeries: true,
  titles: 2, files: 2, bytes: 2_000_000_000,
});

const file = (path: string, label: string) => ({
  kind: "file", path, label, size: 1_000_000_000, season: null, episode: null,
  modified: "2026-09-01", match: "matched", titleType: "movie", favorite: false,
});

interface PrepareOptions {
  /** A second library, so paths carry the library prefix as on a server with several. */
  twoLibraries?: boolean;
  /** Holds the answer for the opened group until the test releases it. */
  holdSeries?: Promise<void>;
  /** Films listed ahead of the group, so its tile sits past the first page. */
  fillerBefore?: number;
}

async function prepare(page: Page, type: "movie" | "series", options: PrepareOptions = {}) {
  const requests: URL[] = [];
  // With one library its paths are bare; with several each carries the library's id.
  const prefix = options.twoLibraries ? `${libraryId}/` : "";
  const libraries = options.twoLibraries ? [library(type), library("series", "lib_0000000b", "Shows")] : [library(type)];
  await page.route("**/api/libraries", (route) => route.fulfill({ json: libraries }));
  // The mocked libraries do not exist on the test server: a save sent there would come back
  // without them (switching grouping off again) and leak into the next test. Saves stay here.
  let saved: Record<string, unknown> = {};
  await page.route("**/api/views", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const sent = route.request().postDataJSON() as { libraries?: Record<string, unknown> };
    saved = { ...saved, ...sent.libraries };
    const stored = await (await route.fetch({ method: "GET", postData: undefined })).json() as { libraries: Record<string, unknown> };
    await route.fulfill({ json: { ...stored, libraries: { ...stored.libraries, ...saved } } });
  });
  await page.route("**/api/library/browse?*", async (route: Route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    const path = url.searchParams.get("path") ?? "";
    const series = url.searchParams.get("series");
    const grouped = url.searchParams.get("groupSeries") === "1";
    if (options.twoLibraries && !path) {
      const items = libraries.map((entry) => ({
        kind: "library", libraryId: entry.id, name: entry.name, label: entry.name, type: entry.type,
        enabled: true, fileCount: 2, titles: 2, size: 2_000_000_000, unreachable: false, readOnly: false, path: entry.id,
      }));
      await route.fulfill({ json: { path: "", items, total: items.length, pending: false } });
      return;
    }
    if (series === String(seriesId) && options.holdSeries) await options.holdSeries;
    // An unrelated film sorts first in the library itself, so a stale listing would offer it.
    const ungrouped = [file(`${prefix}${unrelated}`, "Aardvark"), file(`${prefix}${firstPart}`, "Part One"), file(`${prefix}${secondPart}`, "Part Two")];
    const filler = Array.from({ length: options.fillerBefore ?? 0 }, (_, index) =>
      file(`${prefix}Filler ${String(index).padStart(3, "0")}.mkv`, `Filler ${String(index).padStart(3, "0")}`));
    const all = series === String(seriesId)
      ? [file(`${prefix}${firstPart}`, "Part One"), file(`${prefix}${secondPart}`, "Part Two")]
      : grouped
        // The unrelated film comes first, so a stale listing would hand it to Whole series.
        ? [...filler, file(`${prefix}${unrelated}`, "Aardvark"), {
          kind: "series", seriesId, path: `${prefix}series:${seriesId}`, name: "Test Saga", filmCount: 2,
          size: 2_000_000_000, modified: "2026-09-01", parts: [`${prefix}${firstPart}`, `${prefix}${secondPart}`],
          posters: ["/poster-one.jpg", "/poster-two.jpg"],
        }]
        : [...filler, ...ungrouped];
    const skip = Number(url.searchParams.get("skip") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 60);
    const items = all.slice(skip, skip + limit);
    await route.fulfill({ json: {
      path: options.twoLibraries ? libraryId : "", items, total: all.length, pending: false,
      ...(series ? { series: Number(series) } : {}),
    } });
  });
  await page.goto("/");
  await goToView(page, "Library");
  if (options.twoLibraries) await page.locator(`[data-path="${libraryId}"] .library-open, [data-path="${libraryId}"] button`).first().click();
  return requests;
}

async function prepareDetail(page: Page) {
  await page.route("**/api/library/source", async (route) => {
    const path = (route.request().postDataJSON() as { path?: string }).path ?? firstPart;
    await route.fulfill({ json: {
      sourceId: `exact:${path}`, kind: "library", playable: true,
      behaviorHints: { filename: path, videoSize: 1_000_000_000 },
    } });
  });
  await page.route("**/api/library/identity?*", (route) => route.fulfill({ json: {
    path: firstPart, key: firstPart, kind: "movie", file: true, label: "Part One",
    parsed: { title: "Part One", query: "Part One" }, match: "matched",
    bound: { type: "movie", id: "tt-part-one", name: "Part One" },
  } }));
  await page.route("**/api/local-streams/**", (route) => route.fulfill({ json: [{
    sourceId: `lib:${firstPart}`, kind: "library", playable: true, localPath: firstPart,
    libraryName: "Films", behaviorHints: { filename: firstPart, videoSize: 1_000_000_000 },
  }] }));
  await page.route("**/api/progress/*", (route) => route.fulfill({ json: null }));
  await page.route("**/api/meta/movie/*/extras*", (route) => route.fulfill({ json: {
    source: "tmdb", people: [], related: [],
  } }));
  await page.route("**/api/meta/movie/*/film-series*", (route) => route.fulfill({ json: { series: null } }));
}

test.beforeEach(async ({ request }) => {
  await resetViews(request);
  expect((await request.patch("/api/settings", { data: { uiLanguage: "en" } })).ok()).toBe(true);
});

test.afterEach(async ({ request }) => {
  await request.patch("/api/settings", { data: { uiLanguage: "cs" } });
});

test("a movie library groups two films into one series tile", async ({ page }) => {
  const requests = await prepare(page, "movie");
  const toggle = page.getByRole("button", { name: "Group film series", exact: true });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await toggle.click();

  const tile = page.locator(`[data-path="series:${seriesId}"]`);
  await expect(page.locator('.browse-item[data-path^="series:"]')).toHaveCount(1);
  await expect(tile).toContainText("Test Saga");
  await expect(tile).toContainText("2 films");
  expect(requests.some((url) => url.searchParams.get("groupSeries") === "1")).toBe(true);
});

test("a series library has no film-series grouping toggle", async ({ page }) => {
  await prepare(page, "series");
  await expect(page.getByRole("button", { name: "Group film series", exact: true })).toHaveCount(0);
});

test("a group opens its parts, Whole series opens the first detail, and the crumb restores focus", async ({ page }) => {
  const requests = await prepare(page, "movie");
  await prepareDetail(page);
  await page.getByRole("button", { name: "Group film series", exact: true }).click();

  const tile = page.locator(`[data-path="series:${seriesId}"] .library-open`);
  await tile.focus();
  await page.keyboard.press("Enter");
  await expect(tile).toHaveCount(0);
  await expect(page.locator(".browse-item", { hasText: "Part One" })).toBeVisible();
  await expect(page.locator(".browse-item", { hasText: "Part Two" })).toBeVisible();
  await expect(page.locator(".crumbs")).toContainText("Test Saga");
  const seriesRequest = requests.find((url) => url.searchParams.get("series") === String(seriesId));
  expect(seriesRequest?.searchParams.get("groupSeries")).toBeNull();

  await page.getByRole("button", { name: "Whole series", exact: true }).click();
  await expect(page.locator(".library-title-detail")).toBeVisible();
  await expect(page.locator(".crumbs")).toContainText("Part One");
  await page.locator(".library-back").click();
  await expect(page.locator(".browse-item", { hasText: "Part One" })).toBeVisible();

  await page.locator(".crumbs").getByRole("button", { name: "Library", exact: true }).click();
  const restored = page.locator(`[data-path="series:${seriesId}"] .library-open`);
  await expect(restored).toBeFocused();
});

test("Whole series waits for the group's own answer and never offers the library's first film", async ({ page }) => {
  let release!: () => void;
  const holdSeries = new Promise<void>((resolve) => { release = resolve; });
  await prepare(page, "movie", { holdSeries });
  await prepareDetail(page);
  await page.getByRole("button", { name: "Group film series", exact: true }).click();
  // The poster mosaic keeps moving, so the tile is opened from the keyboard as a user would.
  await page.locator(`[data-path="series:${seriesId}"] .library-open`).focus();
  await page.keyboard.press("Enter");

  // The breadcrumb already names the group, but its answer has not come.
  await expect(page.locator(".crumbs")).toContainText("Test Saga");
  await expect(page.getByRole("button", { name: "Whole series", exact: true })).toHaveCount(0);
  await expect(page.locator(".browse-item", { hasText: "Aardvark" })).toHaveCount(0);

  release();
  await expect(page.locator(".browse-item", { hasText: "Part One" })).toBeVisible();
  await expect(page.locator(".browse-item", { hasText: "Aardvark" })).toHaveCount(0);
  await page.getByRole("button", { name: "Whole series", exact: true }).click();
  await expect(page.locator(".crumbs")).toContainText("Part One");
});

test("closing a group returns focus to its tile on a server with several libraries", async ({ page }) => {
  await prepare(page, "movie", { twoLibraries: true });
  await page.getByRole("button", { name: "Group film series", exact: true }).click();

  const tile = page.locator(`[data-path="${libraryId}/series:${seriesId}"] .library-open`);
  await tile.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".browse-item", { hasText: "Part Two" })).toBeVisible();

  await page.locator(".crumbs").getByRole("button", { name: "Films", exact: true }).click();
  await expect(tile).toBeFocused();
});

test("closing a group from a later page loads pages until its tile can take focus again", async ({ page }) => {
  await prepare(page, "movie", { fillerBefore: 70 });
  await page.getByRole("button", { name: "Group film series", exact: true }).click();
  const tile = page.locator(`[data-path="series:${seriesId}"] .library-open`);
  await expect(page.locator(".browse-item", { hasText: "Filler 000" })).toBeVisible();
  await expect(tile).toHaveCount(0);
  // Scrolling to the button already loads the next page, which may take it away before the click.
  await page.getByRole("button", { name: /Load more/ }).scrollIntoViewIfNeeded();
  await expect(async () => {
    if (!await tile.count()) await page.getByRole("button", { name: /Load more/ }).click({ timeout: 1_000 });
    await expect(tile).toHaveCount(1, { timeout: 1_000 });
  }).toPass();

  await tile.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".browse-item", { hasText: "Part Two" })).toBeVisible();

  // The listing comes back from its first page, where the tile is not.
  await page.locator(".crumbs").getByRole("button", { name: "Library", exact: true }).click();
  await expect(tile).toBeFocused();
});
