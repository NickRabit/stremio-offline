import { expect, test, type Page, type Route } from "@playwright/test";
import { goToView } from "./nav";
import { resetViews } from "./library-tools";

const libraryId = "lib_0000000a";
const seriesId = 100;
const firstPart = "Part One.mkv";
const secondPart = "Part Two.mkv";

const library = (type: "movie" | "series") => ({
  id: libraryId, name: "Films", type, root: "/films", enabled: true, order: 0,
  addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: false, autoScanMetadata: true,
  unreachable: false, readOnly: false, writable: true, defaultMovie: true, defaultSeries: true,
  titles: 2, files: 2, bytes: 2_000_000_000,
});

const file = (path: string, label: string) => ({
  kind: "file", path, label, size: 1_000_000_000, season: null, episode: null,
  modified: "2026-09-01", match: "matched", titleType: "movie", favorite: false,
});

async function prepare(page: Page, type: "movie" | "series") {
  const requests: URL[] = [];
  await page.route("**/api/libraries", (route) => route.fulfill({ json: [library(type)] }));
  await page.route("**/api/library/browse?*", async (route: Route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    const series = url.searchParams.get("series");
    const grouped = url.searchParams.get("groupSeries") === "1";
    const items = series === String(seriesId)
      ? [file(firstPart, "Part One"), file(secondPart, "Part Two")]
      : grouped
        ? [{
          kind: "series", seriesId, path: `series:${seriesId}`, name: "Test Saga", filmCount: 2,
          size: 2_000_000_000, modified: "2026-09-01", parts: [firstPart, secondPart],
          posters: ["/poster-one.jpg", "/poster-two.jpg"],
        }]
        : [file(firstPart, "Part One"), file(secondPart, "Part Two")];
    await route.fulfill({ json: { path: "", items, total: items.length, pending: false } });
  });
  await page.goto("/");
  await goToView(page, "Library");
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
