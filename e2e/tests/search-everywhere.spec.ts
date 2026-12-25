import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { addonManifest } from "../../playwright.config";
import { catalogTrigger, scopeTrigger } from "./catalog-picker";
import { reload } from "./nav";

const placeholder = "Hledat v katalozích a knihovnách…";

const delayCatalog = (request: APIRequestContext, catalog: string, ms: number) =>
  request.get(new URL(`/catalog-delay?catalog=${encodeURIComponent(catalog)}&ms=${ms}`, addonManifest).href);

const openSearch = async (page: Page) => {
  await page.locator(".topbar-search").click();
  await expect(page.locator("main.view-search")).toBeVisible();
  const box = page.getByRole("combobox", { name: placeholder });
  await expect(box).toBeFocused();
  return box;
};

const search = async (page: Page, query = "Zkušební") => {
  const box = await openSearch(page);
  await box.fill(query);
  await box.press("Enter");
  return box;
};

test.afterEach(async ({ request }) => {
  await delayCatalog(request, "e2e-movies", 0);
  await delayCatalog(request, "e2e-series", 0);
});

test("the top bar and Ctrl+K open Search, while an editable field keeps the shortcut", async ({ page }) => {
  await page.goto("/");
  await openSearch(page);

  await page.locator("aside.sidebar nav").getByRole("button", { name: "Katalog", exact: true }).click();
  await page.keyboard.press("Control+K");
  await expect(page.locator("main.view-search")).toBeVisible();
  await expect(page.getByRole("combobox", { name: placeholder })).toBeFocused();

  await page.locator("aside.sidebar nav").getByRole("button", { name: "Katalog", exact: true }).click();
  const catalogField = page.getByPlaceholder("Hledat ve všech doplňcích naráz…");
  await catalogField.fill("Zkušební");
  await catalogField.press("Control+K");
  await expect(page.locator("main.view-catalog")).toBeVisible();
  await expect(page.locator("main.view-search")).toHaveCount(0);
  await expect(catalogField).toHaveValue("Zkušební");
});

test("a fast catalog paints while a delayed one is still searching", async ({ page, request }) => {
  await delayCatalog(request, "e2e-series", 8_000);
  await page.goto("/");
  await search(page);

  await expect(page.locator("[data-search-card][title=\"Zkušební film\"]").filter({ hasText: "· Film" })).toBeVisible({ timeout: 2_000 });
  await expect(page.locator(".search-source-summary")).toHaveText("Stále se hledá 1 zdroj");
  await expect(page.locator("[data-search-card][title=\"Zkušební seriál\"]").filter({ hasText: "· Seriál" })).toBeVisible({ timeout: 15_000 });
});

test("source filters start a fresh generation and drop old cards", async ({ page }) => {
  await page.goto("/");
  await search(page);
  await expect(page.locator("[data-search-card][title=\"Zkušební film\"]").filter({ hasText: "· Film" })).toBeVisible();
  await expect(page.locator("[data-search-card][title=\"Zkušební seriál\"]").filter({ hasText: "· Seriál" })).toBeVisible();

  // The library may already hold titles from earlier specs, so the libraries answer is not assumed
  // to be empty: every card on screen has to come from that search's own answers.
  const libraryMembers = new Set<string>();
  let librarySession = "";
  page.on("response", async (response) => {
    if (response.request().method() !== "POST" || !/\/api\/search\/everywhere(\/[^/]+\/poll)?$/.test(new URL(response.url()).pathname)) return;
    const answer = await response.json().catch(() => null) as { id?: string; snapshot?: { clusters: Array<{ memberKeys: string[] }>; unidentified: Array<{ memberKeys: string[] }> } } | null;
    if (answer?.id) librarySession = answer.id;
    if (!librarySession || !response.url().includes(librarySession) && !answer?.id) return;
    for (const cluster of [...(answer?.snapshot?.clusters ?? []), ...(answer?.snapshot?.unidentified ?? [])]) {
      for (const key of cluster.memberKeys) libraryMembers.add(key);
    }
  });
  const librariesRequest = page.waitForRequest((request) =>
    request.method() === "POST"
    && request.url().endsWith("/api/search/everywhere")
    && request.postDataJSON()?.sources?.[0] === "local"
    && request.postDataJSON()?.sources?.[1] === "remote");
  const librariesResponse = page.waitForResponse((response) =>
    response.request().method() === "POST" && response.url().endsWith("/api/search/everywhere"));
  await page.locator(".search-filters").getByRole("button", { name: "Knihovny", exact: true }).click();
  const body = (await librariesRequest).postDataJSON();
  expect(body.query).toBe("Zkušební");
  expect(body.sources).toEqual(["local", "remote"]);
  await librariesResponse;
  // Once every source has answered the status row leaves the page.
  await expect(page.locator(".search-source-strip")).toHaveCount(0);
  const shown = await page.locator("[data-search-card]").evaluateAll((cards) => cards.map((card) => (card as HTMLElement).dataset.primaryMember ?? ""));
  for (const key of shown) expect(libraryMembers.has(key), `card ${key} is not from the libraries search`).toBe(true);

  const catalogRequest = page.waitForRequest((request) =>
    request.method() === "POST"
    && request.url().endsWith("/api/search/everywhere")
    && request.postDataJSON()?.sources?.[0] === "catalog");
  await page.locator(".search-filters").getByRole("button", { name: "Katalog", exact: true }).click();
  expect((await catalogRequest).postDataJSON().sources).toEqual(["catalog"]);
  await expect(page.getByRole("button", { name: /Zkušební film/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Zkušební film/ })).toHaveCount(1);
});

test("a card opens the title page and Back restores the same Search", async ({ page }) => {
  await page.goto("/");
  await search(page);
  const card = page.locator("[data-search-card][title=\"Zkušební film\"]");
  await expect(card).toBeVisible();
  // One copy from one addon needs no question: the card opens its title page directly.
  await card.click();
  await expect(page.getByRole("dialog", { name: "Kde otevřít Zkušební film" })).toHaveCount(0);
  await expect(page.locator(".catalogue-title-detail")).toContainText("Zkušební film");

  await page.locator(".browse-head .library-back").click();
  await expect(page.locator("main.view-search")).toBeVisible();
  await expect(page.getByRole("combobox", { name: placeholder })).toHaveValue("Zkušební");
  await expect(page.locator("[data-search-card][title=\"Zkušební film\"]")).toBeVisible();
});

test("Search remembers a query and drops it under the field the way the Catalog search does", async ({ page }) => {
  await page.goto("/");
  await page.request.delete("/api/search/history");
  try {
    await search(page);
    await expect(page.locator("[data-search-card][title=\"Zkušební film\"]")).toBeVisible();

    const form = page.locator("form.search-everywhere-form");
    const box = page.getByRole("combobox", { name: placeholder });
    const list = page.getByRole("listbox", { name: "Návrhy" });
    await form.getByRole("button", { name: "Vymazat" }).click();
    await expect(box).toHaveValue("");
    await expect(list).toHaveCount(0);
    await box.focus();
    await expect(list.getByRole("option")).toHaveText([/Zkušební/]);

    await list.getByRole("option", { name: /Zkušební/ }).click();
    await expect(box).toHaveValue("Zkušební");
    await expect(list).toHaveCount(0);
    await expect(page.locator("[data-search-card][title=\"Zkušební film\"]")).toBeVisible();

    await form.getByRole("button", { name: "Vymazat" }).click();
    await box.focus();
    await box.press("ArrowDown");
    await box.press("Shift+Delete");
    await expect(list).toHaveCount(0);
    await reload(page);
    await (await openSearch(page)).focus();
    await expect(page.locator("#search-all-suggestions")).toHaveCount(0);
  } finally {
    await page.request.delete("/api/search/history");
  }
});

test("Search keeps the query out of the URL and browser storage", async ({ page }) => {
  await page.goto("/");
  await search(page);
  await expect(page.locator("[data-search-card][title=\"Zkušební film\"]")).toBeVisible();

  expect(page.url()).not.toContain("Zkušební");
  const stored = await page.evaluate(() => JSON.stringify({
    local: Object.entries(localStorage),
    session: Object.entries(sessionStorage),
  }));
  expect(stored).not.toContain("Zkušební");
});

const stubSearchPeople = async (page: Page) => {
  await page.route("**/e2e-person.svg", async (route) => {
    await route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>` });
  });
  await page.route("**/api/person/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.includes("/title/")) {
      await route.fulfill({ json: { id: "tt-e2e-movie" } });
      return;
    }
    await route.fulfill({ json: {
      id: 287,
      name: "Brad Pitt",
      photo: "/e2e-person.svg",
      knownFor: "acting",
      total: 1,
      sections: [
        { key: "acting", titles: [
          { type: "movie", tmdbId: 1, id: "tt-e2e-movie", name: "Pulp Fiction", year: "1994" },
        ] },
      ],
    } });
  });
  await page.route("**/api/person/search*", async (route) => {
    await route.fulfill({ json: {
      people: [
        { id: 287, name: "Brad Pitt", photo: "/e2e-person.svg", knownFor: "acting", knownTitles: ["Fight Club", "Ocean's Eleven"] },
        { id: 138, name: "Quentin Tarantino", knownFor: "crew", knownTitles: ["Pulp Fiction", "Kill Bill"] },
        { id: 3, name: "Person Three", knownFor: "acting", knownTitles: ["One", "Two"] },
        { id: 4, name: "Person Four", knownFor: "acting", knownTitles: ["One", "Two"] },
        { id: 5, name: "Person Five", knownFor: "acting", knownTitles: ["One", "Two"] },
        { id: 6, name: "Person Six", knownFor: "acting", knownTitles: ["One", "Two"] },
        { id: 7, name: "Person Seven", knownFor: "acting", knownTitles: ["One", "Two"] },
        { id: 8, name: "Person Eight", knownFor: "acting", knownTitles: ["One", "Two"] },
      ],
    } });
  });
};

test("a People row opens a person and Back returns to the results", async ({ page }) => {
  await stubSearchPeople(page);
  await page.goto("/");
  await search(page);
  const row = page.locator("section.search-people");
  await expect(row.getByRole("heading", { name: "Osoby" })).toBeVisible();
  await expect(row.locator("button.search-person", { hasText: "Brad Pitt" })).toBeVisible();
  await expect(page.locator("[data-search-card][title=\"Zkušební film\"]")).toBeVisible();
  await row.locator("button.search-person", { hasText: "Brad Pitt" }).click();
  const person = page.locator(".person-view");
  await expect(person).toBeVisible();
  await expect(person.locator(".search-return")).toHaveText(/Zpět na hledání/);
  await expect(person.getByRole("heading", { name: "Herectví" })).toBeVisible();
  await person.locator(".search-return").click();
  await expect(page.locator(".person-view")).toHaveCount(0);
  await expect(page.locator("main.view-search")).toBeVisible();
  await expect(page.locator("section.search-people button.search-person", { hasText: "Brad Pitt" })).toBeVisible();
  await expect(page.locator("[data-search-card][title=\"Zkušební film\"]")).toBeVisible();
});

test.describe("compact navigation", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("Catalog controls stay in place and the mobile navigation keeps five entries", async ({ page }) => {
    await page.goto("/");
    await expect(scopeTrigger(page)).toBeVisible();
    await expect(catalogTrigger(page)).toBeVisible();
    await expect(page.getByPlaceholder("Hledat ve všech doplňcích naráz…")).toBeVisible();
    await expect(page.locator("aside.sidebar nav button:visible")).toHaveCount(5);
  });

  test("the People row does not scroll the page sideways", async ({ page }) => {
    await stubSearchPeople(page);
    await page.goto("/");
    await search(page);
    await expect(page.locator("section.search-people button.search-person", { hasText: "Brad Pitt" })).toBeVisible();
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(overflow).toBe(true);
  });
});
