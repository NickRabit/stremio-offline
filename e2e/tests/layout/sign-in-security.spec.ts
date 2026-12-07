import { expect, test } from "@playwright/test";
import { openSettings } from "../nav";

test("sign-in security rows fit long names and addresses", async ({ page }) => {
  const typedName = "A".repeat(64);
  const source = "2001:0db8:85a3:0000:0000:8a2e:0370:7334";
  const range = "2001:db8:85a3::/64";
  const at = Date.parse("2026-09-21T12:00:00Z");

  await page.route("**/api/security/sign-ins**", (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({ json: url.pathname.endsWith("/summary") ? {
      available: true,
      from: at - 86_400_000,
      to: at,
      totals: {
        password_failed: 4,
        factor_required: 1,
        factor_failed: 2,
        success: 3,
        throttled: 0,
        challenge_expired: 0,
        unresolved: 0,
      },
      topSources: [{ source, failures: 2, lastAt: at }],
    } : {
      available: true,
      items: [{
        id: "attempt-1",
        at,
        outcome: "password_failed",
        source,
        typedName,
        account: null,
        device: "Firefox on Linux",
        newAddress: true,
        newDevice: true,
      }],
    } });
  });

  await page.route("**/api/security/rules", (route) => route.fulfill({ json: {
    available: true,
    bans: [{
      id: "ban-1",
      kind: "manual",
      range,
      startedAt: at,
      expiresAt: at + 86_400_000,
      actor: "ada",
      reason: "R".repeat(64),
    }],
    exceptions: [
      { id: "allow-1", range: "192.0.2.0/24", createdAt: at, actor: null, seeded: true },
      { id: "allow-2", range: "2001:db8:abcd::/48", createdAt: at, actor: "ada", seeded: false },
    ],
    currentAddress: source,
    canCreateBan: true,
  } }));

  await page.goto("/");
  // Attempts sit next to the address rules in Settings, not in Statistics.
  await openSettings(page, "Zabezpečení a soukromí");

  const security = page.locator(".stats-signins");
  await expect(security.getByText(typedName)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1)).toBe(true);
  for (const control of await security.locator("select, button").all()) {
    const box = await control.boundingBox();
    expect(box!.width).toBeGreaterThanOrEqual(24);
    expect(box!.height).toBeGreaterThanOrEqual(24);
  }
});
