import { createHmac } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page, type Route } from "@playwright/test";
import { appUrl } from "../../playwright.config";
import { openSettingsSection } from "./nav";

// The web sign-in by phone: a signed-out browser shows a code, a phone approves it, and the
// browser ends up with its own session. Every requesting browser and every phone is an isolated
// context, and each test makes its own accounts so that no other spec's session is touched.

const SESSION = "stremio_offline_session";
// The shared administrator's saved session: a phone that is already signed in costs no
// password sign-in, and those are limited per address across the whole suite.
const ADMIN_STATE = "e2e/.tmp/session.json";
const ADMIN = "e2e-admin";
const signedOut = { cookies: [], origins: [] };

const base32 = (text: string) => {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const character of text.replace(/\s/g, "").toUpperCase()) {
    value = (value << 5) | alphabet.indexOf(character);
    bits += 5;
    if (bits >= 8) { bits -= 8; bytes.push((value >>> bits) & 255); }
  }
  return Buffer.from(bytes);
};

const totp = (secret: string, step: number) => {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", base32(secret)).update(counter).digest();
  const offset = digest[digest.length - 1]! & 15;
  const binary = ((digest[offset]! & 127) << 24) | (digest[offset + 1]! << 16) | (digest[offset + 2]! << 8) | digest[offset + 3]!;
  return String(binary % 1_000_000).padStart(6, "0");
};

const stepNow = () => Math.floor(Date.now() / 30_000);

interface Account { id: string; username: string; password: string }

const createAccount = async (request: APIRequestContext, prefix: string): Promise<Account> => {
  const username = `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const password = `${prefix}-password`;
  const created = await request.post("/api/users", {
    data: { username, password, role: "user", permissions: { downloadToLibrary: false, downloadToDevice: true } },
  });
  expect(created.status()).toBe(201);
  return { id: (await created.json() as { id: string }).id, username, password };
};

/** Turns the factor on through the API and returns the secret and the step its enabling used. */
const enableTwoFactor = async (playwright: { request: { newContext: (options: object) => Promise<APIRequestContext> } }, account: Account) => {
  const own = await playwright.request.newContext({ baseURL: appUrl, storageState: signedOut });
  try {
    expect((await own.post("/api/auth/login", { data: { username: account.username, password: account.password, remember: true } })).ok()).toBe(true);
    const setup = await own.post("/api/auth/two-factor/setup", { data: { currentPassword: account.password } });
    expect(setup.ok()).toBe(true);
    const { secret } = await setup.json() as { secret: string };
    const step = stepNow();
    const enabled = await own.post("/api/auth/two-factor/enable", { data: { code: totp(secret, step) } });
    expect(enabled.ok(), await enabled.text()).toBe(true);
    return { secret, step };
  } finally {
    await own.dispose();
  }
};

/** A reverse proxy that serves the instance under a path prefix, on an address that is not
 *  loopback, so a phone could reach it and the requesting browser offers a QR code. */
const prefixProxy = async (prefix: string) => {
  const address = Object.values(os.networkInterfaces()).flat()
    .find((entry) => entry && entry.family === "IPv4" && !entry.internal)?.address;
  if (!address) throw new Error("No non-loopback IPv4 address to publish the proxy on.");
  const target = new URL(appUrl);
  const server = http.createServer((req, res) => {
    const raw = req.url ?? "/";
    const path = raw === prefix ? "/" : raw.startsWith(`${prefix}/`) || raw.startsWith(`${prefix}?`) ? raw.slice(prefix.length) || "/" : raw;
    const upstream = http.request({
      host: target.hostname, port: target.port, path, method: req.method,
      headers: { ...req.headers, "x-forwarded-prefix": prefix },
    }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on("error", () => { res.statusCode = 502; res.end(); });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://${address}:${port}`,
    url: `http://${address}:${port}${prefix}/`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
};

/** Holds the page's next approved poll: the server answers it, and the page sees the answer --
 *  cookie included -- only once the test releases it. The answer is fetched through a request
 *  context of its own, because `route.fetch` would store its cookie in the page's context at once. */
const holdApprovedPoll = async (page: Page, playwright: { request: { newContext: (options: object) => Promise<APIRequestContext> } }) => {
  let armed = false;
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let answered!: (cookie: string) => void;
  const answer = new Promise<string>((resolve) => { answered = resolve; });
  const direct = await playwright.request.newContext({ baseURL: appUrl, storageState: signedOut });
  await page.route("**/api/auth/pair/poll", async (route) => {
    if (!armed) return route.continue();
    const { cookie: _cookie, ...headers } = route.request().headers();
    const response = await direct.post("/api/auth/pair/poll", { headers, data: route.request().postData() ?? "" });
    answered(response.headers()["set-cookie"] ?? "");
    await released;
    await route.fulfill({ response });
  });
  return {
    arm: () => { armed = true; },
    /** The cookie the held answer carries, once the server has answered. */
    answer,
    release,
    dispose: () => direct.dispose(),
  };
};

const signIn = async (page: Page, account: Account) => {
  const form = page.locator("form.login-card");
  await form.locator('input[autocomplete="username"]').fill(account.username);
  await form.locator('input[autocomplete="current-password"]').fill(account.password);
  await form.locator("button.primary").click();
};

const startPhoneSignIn = async (page: Page) => {
  await page.locator("form.login-card button.login-phone").click();
  const panel = page.locator(".phone-sign-in");
  await expect(panel.locator(".pair-device-code")).toHaveText(/^[0-9A-Z]{4} [0-9A-Z]{4}$/);
  return { panel, code: (await panel.locator(".pair-device-code").innerText()).replace(" ", "") };
};

const whoAmI = (page: Page) => page.evaluate(async () => {
  const response = await fetch("/api/auth/me");
  return { status: response.status, body: await response.json() as { username?: string } };
});

const sessionCookie = async (context: BrowserContext) =>
  (await context.cookies()).find((cookie) => cookie.name === SESSION)?.value;

const newPhone = async (browser: Browser, baseURL?: string) => {
  const context = await browser.newContext({ storageState: signedOut, ...(baseURL ? { baseURL } : {}) });
  return { context, page: await context.newPage() };
};

test("behind a reverse-proxy prefix, a phone that needs 2FA approves the QR and the browser signs in as that account", async ({ browser, request, playwright }) => {
  test.setTimeout(120_000);
  const account = await createAccount(request, "phone-qr");
  const proxy = await prefixProxy("/offline");
  const requester = await browser.newContext({ storageState: signedOut });
  const phone = await newPhone(browser);
  try {
    const { secret, step: enabledStep } = await enableTwoFactor(playwright, account);
    const page = await requester.newPage();
    await page.goto(proxy.url);
    const { panel, code } = await startPhoneSignIn(page);
    const qr = panel.locator("img.phone-sign-in-qr");
    await expect(qr).toBeVisible();
    const link = await qr.getAttribute("data-link");
    expect(link).toBe(`${proxy.url}?pair=${code}`);
    await expect(panel.locator(".phone-sign-in-local")).toHaveCount(0);

    // Scanning only opens the approval page: nothing is approved until the phone says so.
    await phone.page.goto(link!);
    await expect(phone.page.locator("form.login-card .login-warning")).toBeVisible();
    await signIn(phone.page, account);
    const factor = phone.page.locator('form.login-card input[autocomplete="one-time-code"]');
    await expect(factor).toBeVisible();
    // A code is accepted once: wait for a step the enabling did not use.
    while (stepNow() <= enabledStep) await phone.page.waitForTimeout(500);
    // The sixth digit submits the code on its own.
    await factor.fill(totp(secret, stepNow()));

    const dialog = phone.page.locator(".pair-device-card");
    await expect(dialog.locator(".pair-device-code")).toHaveText(`${code.slice(0, 4)} ${code.slice(4)}`);
    await expect(dialog.locator(".pair-facts")).toContainText(account.username);
    await expect(dialog.locator(".pair-facts")).toContainText("Chrome");
    expect(await sessionCookie(requester)).toBeUndefined();
    await expect(page.locator(".phone-sign-in")).toBeVisible();

    await dialog.locator(".dialog-foot button.primary").click();
    await expect(dialog).toHaveCount(0);

    await expect(page.locator("aside.sidebar nav")).toBeVisible({ timeout: 15_000 });
    expect(await whoAmI(page)).toMatchObject({ status: 200, body: { username: account.username } });
    const browserCookie = await sessionCookie(requester);
    expect(browserCookie).toBeTruthy();
    expect(browserCookie).not.toBe(await sessionCookie(phone.context));
    expect(page.url()).toBe(proxy.url);
  } finally {
    await requester.close().catch(() => undefined);
    await phone.context.close().catch(() => undefined);
    await proxy.close();
    await request.delete(`/api/users/${account.id}`).catch(() => undefined);
  }
});

test("on localhost there is no QR: the code is approved from a signed-in phone's Settings", async ({ browser }) => {
  test.setTimeout(90_000);
  const requester = await browser.newContext({ storageState: signedOut });
  const phoneContext = await browser.newContext({ storageState: ADMIN_STATE });
  const phone = { context: phoneContext, page: await phoneContext.newPage() };
  try {
    const page = await requester.newPage();
    await page.goto(appUrl.replace("127.0.0.1", "localhost"));
    const { panel, code } = await startPhoneSignIn(page);
    await expect(panel.locator("img.phone-sign-in-qr")).toHaveCount(0);
    await expect(panel.locator(".phone-sign-in-local")).toContainText("localhost");

    await phone.page.goto("/");
    await expect(phone.page.locator("aside.sidebar nav")).toBeVisible();
    // Settings → Account → Pair a device, typing the code the way it is shown.
    await openPairDialog(phone.page);
    const dialog = phone.page.locator(".pair-device-card");
    await dialog.locator("input").fill(`${code.slice(0, 4)} ${code.slice(4)}`);
    await dialog.locator(".dialog-foot button.primary").click();
    await expect(dialog.locator(".pair-facts")).toContainText(ADMIN);
    await dialog.locator(".dialog-foot button.primary").click();
    await expect(dialog).toHaveCount(0);

    await expect(page.locator("aside.sidebar nav")).toBeVisible({ timeout: 15_000 });
    expect(await whoAmI(page)).toMatchObject({ status: 200, body: { username: ADMIN } });
  } finally {
    await requester.close().catch(() => undefined);
    await phone.context.close().catch(() => undefined);
  }
});

/** Opens Settings → Account → Pair a device whatever the interface language is. */
const openPairDialog = async (page: Page) => {
  await page.getByRole("button", { name: /^(Settings|Nastavení)$/ }).first().click();
  const account = await page.getByRole("tab", { name: "Account", exact: true }).count() ? "Account" : "Účet";
  await openSettingsSection(page, account);
  await page.getByRole("button", { name: /^(Pair a device|Spárovat zařízení)$/ }).click();
};

test("a cancel while an approval is in flight leaves no session, and the next sign-in is the one that counts", async ({ browser, request, playwright }) => {
  test.setTimeout(90_000);
  const second = await createAccount(request, "phone-race");
  const requester = await browser.newContext({ storageState: signedOut });
  const phone = { request };
  try {
    const page = await requester.newPage();

    // Hold the browser's poll: the server answers it, the page does not see the answer until released.
    const held = await holdApprovedPoll(page, playwright);
    await page.goto("/");
    const { panel, code } = await startPhoneSignIn(page);
    const headers = { "x-pairing-intent": "approve" };
    const preview = await phone.request.post("/api/auth/pair/inspect", { data: { code }, headers });
    expect(preview.ok()).toBe(true);
    const { nonce } = await preview.json() as { nonce: string };
    held.arm();
    expect((await phone.request.post("/api/auth/pair/approve", { data: { code, nonce }, headers })).status()).toBe(204);

    const lateCookie = await held.answer;
    expect(lateCookie).toContain(`${SESSION}=`);
    const lateToken = /stremio_offline_session=([^;]+)/.exec(lateCookie)![1]!;

    await panel.locator("button:not(.primary)").click();
    held.release();
    await expect(page.locator("form.login-card input[autocomplete='username']")).toBeVisible();

    // The session the abandoned answer carried is revoked on the server.
    const stale = await browser.newContext({ storageState: signedOut, baseURL: appUrl });
    await stale.addCookies([{ name: SESSION, value: lateToken, url: appUrl }]);
    expect((await stale.request.get("/api/auth/me")).status()).not.toBe(200);
    await stale.close();

    await signIn(page, second);
    await expect(page.locator("aside.sidebar nav")).toBeVisible();
    expect(await whoAmI(page)).toMatchObject({ status: 200, body: { username: second.username } });
    expect(await sessionCookie(requester)).not.toBe(lateToken);
    await held.dispose();
  } finally {
    await requester.close().catch(() => undefined);
    await request.delete(`/api/users/${second.id}`).catch(() => undefined);
  }
});

test("a password sign-in in another tab is not replaced by a phone approval that comes later", async ({ browser, request }) => {
  test.setTimeout(90_000);
  const passwordAccount = await createAccount(request, "phone-tab");
  const requester = await browser.newContext({ storageState: signedOut });
  const phone = { request };
  try {
    const waiting = await requester.newPage();
    // Keep this tab on the pairing screen when the password tab broadcasts its account change.
    await waiting.addInitScript(() => {
      const NativeBroadcastChannel = window.BroadcastChannel;
      window.BroadcastChannel = class extends NativeBroadcastChannel {
        constructor(name: string) {
          super(name);
          if (name === "stremio-offline-account") {
            Object.defineProperty(this, "addEventListener", { value: () => undefined });
          }
        }
      };
    });
    await waiting.clock.install();
    await waiting.goto("/");
    const { code } = await startPhoneSignIn(waiting);
    const headers = { "x-pairing-intent": "approve" };
    const preview = await phone.request.post("/api/auth/pair/inspect", { data: { code }, headers });
    expect(preview.ok()).toBe(true);
    const { nonce, username: phoneAccount } = await preview.json() as { nonce: string; username: string };

    const cancelled = waiting.waitForResponse((response) =>
      new URL(response.url()).pathname === "/api/auth/pair/poll" && response.status() === 409);
    const other = await requester.newPage();
    await other.goto("/");
    await signIn(other, passwordAccount);
    await expect(other.locator("aside.sidebar nav")).toBeVisible();
    const passwordCookie = await sessionCookie(requester);
    expect(passwordCookie).toBeTruthy();
    await waiting.bringToFront();
    await waiting.clock.fastForward(5_000);
    await cancelled;

    const approval = await phone.request.post("/api/auth/pair/approve", { data: { code, nonce }, headers });
    expect(approval.status()).toBe(410);
    expect(await approval.json()).toMatchObject({ messageKey: "err.pairInvalid" });

    // The waiting tab's next poll finds the browser signed in and carries on as that session.
    await expect(waiting.locator("aside.sidebar nav")).toBeVisible({ timeout: 15_000 });
    const current = await whoAmI(waiting);
    expect(current).toMatchObject({ status: 200, body: { username: passwordAccount.username } });
    expect(current.body.username).not.toBe(phoneAccount);
    expect(await sessionCookie(requester)).toBe(passwordCookie);
  } finally {
    await requester.close().catch(() => undefined);
    await request.delete(`/api/users/${passwordAccount.id}`).catch(() => undefined);
  }
});

test("a password submit queued behind an approved poll does not replace the session it issued", async ({ browser, request, playwright }) => {
  const passwordAccount = await createAccount(request, "phone-held");
  const requester = await browser.newContext({ storageState: signedOut });
  try {
    const waiting = await requester.newPage();
    const held = await holdApprovedPoll(waiting, playwright);
    await waiting.goto("/");
    const { code } = await startPhoneSignIn(waiting);
    const headers = { "x-pairing-intent": "approve" };
    const preview = await request.post("/api/auth/pair/inspect", { data: { code }, headers });
    expect(preview.ok()).toBe(true);
    const { nonce, username: approvingAccount } = await preview.json() as { nonce: string; username: string };
    held.arm();
    expect((await request.post("/api/auth/pair/approve", { data: { code, nonce }, headers })).status()).toBe(204);
    const lateCookie = await held.answer;
    expect(lateCookie).toContain(`${SESSION}=`);
    const lateToken = /stremio_offline_session=([^;]+)/.exec(lateCookie)![1]!;

    // The approval is already live on the server, though its response has not reached the browser.
    // A password submit in another tab must wait behind the shared sign-in lock.
    const other = await requester.newPage();
    const loginRequests: string[] = [];
    other.on("request", (watched) => {
      if (new URL(watched.url()).pathname === "/api/auth/login") loginRequests.push(watched.url());
    });
    await other.goto("/");
    await signIn(other, passwordAccount);
    const locks = await other.evaluate(() => navigator.locks.query());
    expect(locks.held?.some((lock) => lock.name === "stremio-offline-sign-in")).toBe(true);
    expect(locks.pending?.some((lock) => lock.name === "stremio-offline-sign-in")).toBe(true);
    expect(loginRequests).toEqual([]);
    held.release();

    // The earlier approval lands first; the account-change broadcast gives up the queued submit.
    await expect(waiting.locator("aside.sidebar nav")).toBeVisible({ timeout: 15_000 });
    await expect(other.locator("aside.sidebar nav")).toBeVisible();
    expect(await sessionCookie(requester)).toBe(lateToken);
    const current = await whoAmI(waiting);
    expect(current).toMatchObject({ status: 200, body: { username: approvingAccount } });
    expect(current.body.username).not.toBe(passwordAccount.username);
    expect(await whoAmI(other)).toMatchObject({ status: 200, body: { username: approvingAccount } });

    const heldSession = await browser.newContext({ storageState: signedOut, baseURL: appUrl });
    try {
      await heldSession.addCookies([{ name: SESSION, value: lateToken, url: appUrl }]);
      const me = await heldSession.request.get("/api/auth/me");
      expect(me.status()).toBe(200);
      expect(await me.json()).toMatchObject({ username: approvingAccount });
    } finally {
      await heldSession.close();
    }
    await held.dispose();
  } finally {
    await requester.close().catch(() => undefined);
    await request.delete(`/api/users/${passwordAccount.id}`).catch(() => undefined);
  }
});

test("expiry and denial end the request, and a fresh code still signs in", async ({ browser, request }) => {
  test.setTimeout(90_000);
  const requester = await browser.newContext({ storageState: signedOut });
  const phone = { request };
  try {
    const page = await requester.newPage();
    await page.clock.install();
    await page.goto("/");
    const { panel, code: expiring } = await startPhoneSignIn(page);
    const cancelled = page.waitForRequest("**/api/auth/pair/cancel");
    await page.clock.fastForward("05:01");
    await expect(panel.locator("[role=alert]")).toBeVisible();
    await cancelled;
    const headers = { "x-pairing-intent": "approve" };
    expect((await phone.request.post("/api/auth/pair/inspect", { data: { code: expiring }, headers })).status()).toBe(410);

    await panel.locator("button.primary").click();
    await expect(panel.locator(".pair-device-code")).not.toHaveText(`${expiring.slice(0, 4)} ${expiring.slice(4)}`);
    const denied = (await panel.locator(".pair-device-code").innerText()).replace(" ", "");
    const preview = await (await phone.request.post("/api/auth/pair/inspect", { data: { code: denied }, headers })).json() as { nonce: string };
    expect((await phone.request.post("/api/auth/pair/deny", { data: { code: denied, nonce: preview.nonce }, headers })).status()).toBe(204);
    await page.clock.runFor(5_000);
    await expect(panel.locator("[role=alert]")).toBeVisible();
    expect(await sessionCookie(requester)).toBeUndefined();

    await panel.locator("button.primary").click();
    await expect(panel.locator(".pair-device-code")).not.toHaveText(`${denied.slice(0, 4)} ${denied.slice(4)}`);
    const fresh = (await panel.locator(".pair-device-code").innerText()).replace(" ", "");
    const approval = await (await phone.request.post("/api/auth/pair/inspect", { data: { code: fresh }, headers })).json() as { nonce: string };
    expect((await phone.request.post("/api/auth/pair/approve", { data: { code: fresh, nonce: approval.nonce }, headers })).status()).toBe(204);
    await page.clock.runFor(5_000);
    await expect(page.locator("aside.sidebar nav")).toBeVisible({ timeout: 15_000 });
    expect(await whoAmI(page)).toMatchObject({ status: 200, body: { username: ADMIN } });
  } finally {
    await requester.close().catch(() => undefined);
  }
});
