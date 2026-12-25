import { expect, test } from "@playwright/test";
import { openSettings, reload } from "./nav";

// The stored manifest is what decides which catalogues are offered and which addons
// are asked for streams, so both the per-addon button and the one for the whole list
// have to reach the provider and report what came back. The settings behind them live
// in one dialog, so opening it and saving once has to carry the whole draft.
test.describe("addons", () => {
  const openAddons = async (page: import("@playwright/test").Page) => {
    await page.goto("/");
    await openSettings(page, "Doplňky");
    await expect(page.getByRole("heading", { name: "E2E doplněk" })).toBeVisible();
  };
  const openEditor = async (page: import("@playwright/test").Page) => {
    const card = page.locator(".addon-card", { has: page.getByRole("heading", { name: "E2E doplněk" }) });
    await card.getByRole("button", { name: "Upravit doplněk" }).click();
    const dialog = page.getByRole("dialog", { name: "Upravit doplněk" });
    await expect(dialog).toBeVisible();
    return dialog;
  };
  test("one manifest can be refreshed by hand", async ({ page }) => {
    await openAddons(page);
    const dialog = await openEditor(page);
    await dialog.getByRole("button", { name: "Obnovit manifest", exact: true }).click();
    await expect(page.getByText("Doplněk E2E doplněk je aktuální.")).toBeVisible();
    // The card is rebuilt from the refreshed list; the dialog names the same addon, so
    // the assertion has to say which of the two headings it means.
    await expect(page.locator(".addon-card").getByRole("heading", { name: "E2E doplněk" })).toBeVisible();
  });

  test("the whole list can be refreshed at once", async ({ page }) => {
    await openAddons(page);
    await page.getByRole("button", { name: "Obnovit manifesty", exact: true }).click();
    await expect(page.getByText("Všechny manifesty jsou aktuální.")).toBeVisible();
  });

  test("a catalog order is saved through the resource order route", async ({ page }) => {
    const addons = await page.request.get("/api/addons").then((response) => response.json()) as Array<{
      key: string;
      manifest: { name: string; catalogs?: unknown[] };
    }>;
    const first = addons.find((addon) => addon.manifest.catalogs?.length) ?? addons[0]!;
    const second = { ...first, key: "e2e-catalog-second", manifest: { ...first.manifest, name: "E2E druhý katalog" } };
    const keys = [first.key, second.key];
    await page.route("**/api/addons", async (route) => {
      if (route.request().method() !== "GET") return route.continue();
      const response = await route.fetch();
      return route.fulfill({ response, json: [...addons, second] });
    });
    await page.route("**/api/addons/orders", (route) => route.fulfill({
      json: {
        catalogs: { source: "streams", keys },
        search: { source: "streams", keys },
      },
    }));
    await page.route("**/api/addons/orders/catalogs", (route) => route.fulfill({ status: 204 }));

    await openAddons(page);
    await page.getByRole("button", { name: "Katalogy", exact: true }).click();
    const saved = page.waitForRequest((request) =>
      request.method() === "PUT" && request.url().endsWith("/api/addons/orders/catalogs"));
    await page.getByRole("button", { name: "Posunout níž", exact: true }).first().click();
    expect((await saved).postDataJSON()).toEqual({ order: [second.key, first.key] });
  });

  test("the refresh interval is a setting and survives a reload", async ({ page }) => {
    await page.goto("/");
    await openSettings(page, "Doplňky");

    const interval = page.getByRole("combobox", { name: "Jak často se obnovují manifesty" });
    await interval.selectOption("0");
    await expect(page.getByText("Nastavení uloženo.")).toBeVisible();

    await reload(page);
    await openSettings(page, "Doplňky");
    await expect(page.getByRole("combobox", { name: "Jak často se obnovují manifesty" })).toHaveValue("0");

    await page.getByRole("combobox", { name: "Jak často se obnovují manifesty" }).selectOption("24");
  });

  test("a save rule names the library it goes to", async ({ page }) => {
    await openAddons(page);
    const dialog = await openEditor(page);

    // One library is configured, so its name is the default and the preview spells out the
    // real root instead of the /downloads the form used to hardcode for every install.
    const movies = dialog.getByRole("combobox", { name: "Filmy – knihovna" });
    await expect(movies.locator("option").first()).toHaveText("Výchozí · downloads");
    const [library] = await (await page.request.get("/api/libraries")).json();
    await expect(dialog.locator(".download-rule").first()).toContainText(library.root);
  });

  // Nothing is written until Save, and one press has to carry the whole draft: a
  // half-saved dialog would leave the queue filing downloads by a rule nobody chose.
  test("the dialog stages its changes and saves them in one go", async ({ page }) => {
    await openAddons(page);
    let dialog = await openEditor(page);
    const save = dialog.getByRole("button", { name: "Uložit změny" });
    await expect(save).toBeDisabled();

    await dialog.getByRole("textbox", { name: "Filmy – podsložka" }).fill("Akce");
    await expect(save).toBeEnabled();

    // Leaving with a change asks first; dismissing keeps the dialog, accepting drops the draft.
    const question = page.getByRole("dialog", { name: "Zahodit neuložené změny?" });
    await dialog.getByRole("button", { name: "Zrušit", exact: true }).click();
    // The keyboard starts on the harmless answer, and Escape closes the question alone.
    await expect(question.getByRole("button", { name: "Zrušit", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(question).toBeHidden();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Zrušit", exact: true }).click();
    await question.getByRole("button", { name: "Zahodit", exact: true }).click();
    await expect(dialog).toBeHidden();
    dialog = await openEditor(page);
    await expect(dialog.getByRole("textbox", { name: "Filmy – podsložka" })).toHaveValue("");

    await dialog.getByRole("textbox", { name: "Filmy – podsložka" }).fill("Akce");
    await dialog.getByRole("button", { name: "Uložit změny" }).click();
    await expect(page.getByText("Doplněk aktualizován.")).toBeVisible();

    dialog = await openEditor(page);
    await expect(dialog.getByRole("textbox", { name: "Filmy – podsložka" })).toHaveValue("Akce");
    await dialog.getByRole("textbox", { name: "Filmy – podsložka" }).fill("");
    await dialog.getByRole("button", { name: "Uložit změny" }).click();
    await expect(page.getByText("Doplněk aktualizován.")).toBeVisible();
  });
});
