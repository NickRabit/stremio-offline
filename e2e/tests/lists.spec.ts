import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { goToView, leave } from "./nav";

// One device holds one live session: signing in again here would revoke the shared administrator
// session every later spec runs on, so this spec starts as a new device.
test.use({ storageState: { cookies: [], origins: [] } });

const admin = { username: "e2e-admin", password: "e2e-password" };
const sharedUser = { username: "lists-shared", password: "lists-password" };
const listName = "E2E weekend";

const login = async (request: APIRequestContext, account: { username: string; password: string }) => {
  const answer = await request.post("/api/auth/login", { data: { ...account, remember: true } });
  expect(answer.ok()).toBe(true);
};

const cleanup = async (request: APIRequestContext) => {
  await login(request, admin);
  const lists = await request.get("/api/lists").then((answer) => answer.json()) as {
    lists?: Array<{ id: string; name: string; own: boolean }>;
  };
  for (const list of (lists.lists ?? []).filter((entry) => entry.own && entry.name.startsWith("E2E "))) {
    await request.delete(`/api/lists/${encodeURIComponent(list.id)}`);
  }
  const users = await request.get("/api/users").then((answer) => answer.json()) as Array<{ id: string; username: string }>;
  for (const user of users.filter((entry) => entry.username === sharedUser.username)) {
    await request.delete(`/api/users/${encodeURIComponent(user.id)}`);
  }
  await request.patch("/api/settings", { data: { uiLanguage: "cs", catalogOpen: "panel" } });
};

const openList = async (page: Page, name = listName) => {
  await goToView(page, "Lists", "More");
  const tile = page.locator(".list-tile", { hasText: name });
  await expect(tile).toBeVisible();
  await tile.click();
};

test.beforeEach(async ({ page }) => {
  await login(page.request, admin);
  await cleanup(page.request);
  await login(page.request, admin);
  expect((await page.request.patch("/api/settings", { data: { uiLanguage: "en", catalogOpen: "detail" } })).ok()).toBe(true);
});

test.afterEach(async ({ page }) => {
  await cleanup(page.request).catch(() => undefined);
});

test("a list can be created, filled from a title, pinned to Home, shared and unpinned", async ({ page }) => {
  try {
    const created = await page.request.post("/api/users", {
      data: { username: sharedUser.username, password: sharedUser.password, role: "user" },
    });
    expect(created.status()).toBe(201);

    await page.goto("/");
    await goToView(page, "Lists", "More");
    await page.getByRole("button", { name: "New list", exact: true }).click();
    const createDialog = page.getByRole("dialog", { name: "New list" });
    await createDialog.getByLabel("Name").fill(listName);
    await createDialog.getByLabel("Description").fill("The films for a quiet weekend.");
    await createDialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page.locator(".list-tile", { hasText: listName })).toBeVisible();

    await goToView(page, "Catalog", "More");
    const film = page.getByRole("button", { name: /Zkušební film/ });
    await expect(film).toBeVisible();
    await film.click();
    await expect(page.locator(".catalogue-title-detail")).toContainText("Zkušební film");
    // The top row repeats the action; the labelled one below the title is the one this walks.
    await page.locator(".catalogue-title-detail .detail-secondary").getByRole("button", { name: "Add to list", exact: true }).click();
    const addDialog = page.getByRole("dialog", { name: "Add “Zkušební film” to a list" });
    await addDialog.getByRole("checkbox", { name: listName }).check();
    await addDialog.locator(".dialog-foot").getByRole("button", { name: "Close", exact: true }).click();

    await openList(page);
    await expect(page.locator(".list-title-tile", { hasText: "Zkušební film" })).toBeVisible();
    await page.getByRole("button", { name: "Pin to Home", exact: true }).click();
    await expect(page.getByRole("button", { name: "Unpin from Home", exact: true })).toBeVisible();

    await goToView(page, "Home", "More");
    const homeRow = page.locator(".home-row", { has: page.getByRole("heading", { name: listName }) });
    await expect(homeRow.locator(".browse-item", { hasText: "Zkušební film" })).toBeVisible();

    await openList(page);
    await page.getByRole("button", { name: "Unpin from Home", exact: true }).click();
    await expect(page.getByRole("button", { name: "Pin to Home", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Share", exact: true }).click();
    const shareDialog = page.getByRole("dialog", { name: "Share" });
    await shareDialog.getByRole("checkbox", { name: sharedUser.username }).check();
    await shareDialog.getByRole("button", { name: "Save", exact: true }).click();

    await goToView(page, "Home", "More");
    await expect(page.locator(".home-row", { has: page.getByRole("heading", { name: listName }) })).toHaveCount(0);

    await leave(page);
    await login(page.request, sharedUser);
    await page.goto("/");
    await goToView(page, "Lists", "More");
    await expect(page.getByRole("heading", { name: "Shared with me", exact: true })).toBeVisible();
    const sharedTile = page.locator(".list-tile", { hasText: listName });
    await expect(sharedTile).toContainText("From e2e-admin");
    await sharedTile.click();
    await expect(page.getByRole("button", { name: "Pin to Home", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Delete list", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Pin to Home", exact: true }).click();
    await expect(page.getByRole("button", { name: "Unpin from Home", exact: true })).toBeVisible();
  } finally {
    await cleanup(page.request).catch(() => undefined);
  }
});

// The library's own row menu offers the same "Add to list" as the title detail, for the title
// the folder is bound to, so a film found by browsing needs no detour through its detail.
test("a bound library folder is added to a list from its row menu", async ({ page }) => {
  const downloads = path.resolve("e2e/.tmp/downloads");
  const folder = "E2E list folder";
  await rm(path.join(downloads, folder), { recursive: true, force: true });
  await mkdir(path.join(downloads, folder), { recursive: true });
  await writeFile(path.join(downloads, folder, "film.mp4"), "fixture");
  try {
    expect((await page.request.post("/api/lists", { data: { name: listName } })).ok()).toBe(true);
    expect((await page.request.post("/api/library/match", { data: { path: folder, type: "movie", id: "tt-e2e-movie" } })).ok()).toBe(true);

    await page.goto("/");
    await goToView(page, "Library", "More");
    const menu = page.getByRole("button", { name: `Options: ${folder}`, exact: true });
    await expect(menu).toBeVisible();
    await menu.click();
    await page.getByRole("button", { name: "To list", exact: true }).click();

    const addDialog = page.getByRole("dialog", { name: "Add “Zkušební film” to a list" });
    await addDialog.getByRole("checkbox", { name: listName }).check();
    await expect(addDialog.getByRole("checkbox", { name: listName })).toBeEnabled();
    await addDialog.locator(".dialog-foot").getByRole("button", { name: "Close", exact: true }).click();
    await expect(addDialog).toHaveCount(0);

    await openList(page);
    await expect(page.locator(".list-title-tile", { hasText: "Zkušební film" })).toBeVisible();
  } finally {
    await page.request.post("/api/library/match", { data: { path: folder, id: "", type: "movie" } }).catch(() => undefined);
    await rm(path.join(downloads, folder), { recursive: true, force: true });
  }
});
