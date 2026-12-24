import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { browserDeviceLabel, isLoopbackHost, phoneApprovalUrl, PhoneSignIn } from "./PhoneSignIn";
import { rememberDeviceName } from "./device-name";
import { setLocale } from "./i18n";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const empty = () => new Response(null, { status: 204 });

const TOKEN = "t".repeat(43);
const started = { code: "ABCD2345", pollToken: TOKEN, expiresIn: 300, interval: 5 };
const me = { username: "owner", role: "user" };

interface Call { url: string; body: Record<string, unknown> }

let calls: Call[];
let answers: Map<string, Array<() => Promise<Response> | Response>>;
let root: Root;
let host: HTMLDivElement;
let broadcasts: unknown[];

const answer = (path: string, ...responses: Array<() => Promise<Response> | Response>) => {
  answers.set(path, [...(answers.get(path) ?? []), ...responses]);
};

/** A response the test releases when it chooses, to hold a request in flight. */
const held = () => {
  let release!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => { release = resolve; });
  return { promise, release };
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  localStorage.clear();
  setLocale("en");
  calls = [];
  answers = new Map();
  broadcasts = [];
  vi.stubGlobal("BroadcastChannel", class {
    addEventListener() {}
    removeEventListener() {}
    postMessage(message: unknown) { broadcasts.push(message); }
    close() {}
  });
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : {} });
    const next = answers.get(url)?.shift();
    if (!next) throw new Error(`unexpected ${url}`);
    return next();
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const mount = async () => {
  const onSession = vi.fn();
  const onCancel = vi.fn();
  await act(async () => { root.render(<PhoneSignIn onSession={onSession} onCancel={onCancel}/>); });
  return { onSession, onCancel };
};

const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === label);
const click = async (label: string) => { await act(async () => { button(label)!.click(); }); };
const paths = () => calls.map((call) => call.url);

describe("phoneApprovalUrl", () => {
  it("keeps this page's reverse-proxy prefix and drops its query", () => {
    expect(phoneApprovalUrl("ABCD2345", new URL("https://nas.example/offline/?x=1#top"))).toBe("https://nas.example/offline/?pair=ABCD2345");
    expect(phoneApprovalUrl("ABCD2345", new URL("http://192.168.1.5:8090/"))).toBe("http://192.168.1.5:8090/?pair=ABCD2345");
    expect(phoneApprovalUrl("ABCD2345", new URL("https://nas.example/offline"))).toBe("https://nas.example/offline/?pair=ABCD2345");
    expect(phoneApprovalUrl("ABCD2345", new URL("https://nas.example/offline/index.html"))).toBe("https://nas.example/offline/?pair=ABCD2345");
  });

  it("never points a phone at loopback: it uses the configured address or none", () => {
    for (const here of ["http://localhost:8090/", "http://127.0.0.1:8090/", "http://[::1]:8090/", "http://app.localhost/"]) {
      expect(phoneApprovalUrl("ABCD2345", new URL(here)), here).toBeNull();
      expect(phoneApprovalUrl("ABCD2345", new URL(here), "https://media.example/so/")).toBe("https://media.example/so/?pair=ABCD2345");
    }
    expect(isLoopbackHost("nas.local")).toBe(false);
  });
});

it("labels the browser for the approving phone without personal detail", () => {
  expect(browserDeviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")).toBe("Safari · macOS");
  expect(browserDeviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0")).toBe("Edge · Windows");
  expect(browserDeviceLabel("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36")).toBe("Chrome · Android");
  expect(browserDeviceLabel("curl/8")).toBe("Browser");
});

describe("PhoneSignIn", () => {
  it("shows the code, polls at the server's interval and enters as the approving account", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll", () => json({ status: "pending" }), () => json({ status: "approved", username: "owner", role: "user", language: "en" }));
    answer("/api/auth/me", () => json(me));
    const { onSession } = await mount();
    expect(host.querySelector(".pair-device-code")?.textContent).toBe("ABCD 2345");
    // jsdom serves the page from localhost: no QR, the manual route instead.
    expect(host.querySelector("img.phone-sign-in-qr")).toBeNull();
    expect(host.querySelector(".phone-sign-in-local")?.textContent).toContain("localhost");
    expect(host.textContent).toContain("5:00");
    expect(calls[0]!.body).toEqual({ deviceLabel: browserDeviceLabel() });
    expect(JSON.stringify(host.innerHTML)).not.toContain(TOKEN);

    await advance(4_999);
    expect(paths()).toEqual(["/api/auth/pair/start"]);
    await advance(1);
    expect(calls[1]).toEqual({ url: "/api/auth/pair/poll", body: { pollToken: TOKEN, signedOut: true } });
    expect(broadcasts).toEqual([]);
    await advance(5_000);
    expect(onSession).toHaveBeenCalledWith(me);
    expect(broadcasts).toEqual([{ type: "account-changed" }]);

    // The session is this browser's: leaving the screen does not cancel it.
    act(() => root.unmount());
    root = createRoot(host);
    expect(paths()).not.toContain("/api/auth/pair/cancel");
  });

  it("adding an account asks to replace the one signed in, and enters as the new one", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll", () => json({ status: "pending" }), () => json({ status: "approved", username: "owner", role: "user", language: "en" }));
    answer("/api/auth/me", () => json(me));
    const onSession = vi.fn();
    await act(async () => { root.render(<PhoneSignIn adding onSession={onSession} onCancel={() => undefined}/>); });
    await advance(5_000);
    expect(calls[1]!.body).toEqual({ pollToken: TOKEN, signedOut: false });
    await advance(5_000);
    expect(onSession).toHaveBeenCalledWith(me);
  });

  it("a cancel that comes after the account was replaced enters as the new one instead of signing everybody out", async () => {
    const poll = held();
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll", () => poll.promise);
    answer("/api/auth/me", () => json(me), () => json(me));
    const onSession = vi.fn();
    const onCancel = vi.fn();
    await act(async () => { root.render(<PhoneSignIn adding onSession={onSession} onCancel={onCancel}/>); });
    await advance(5_000);
    await click("Cancel");
    await act(async () => { poll.release(json({ status: "approved", username: "owner", role: "user", language: "en" })); });
    await advance(0);
    expect(onSession).toHaveBeenCalledWith(me);
    expect(onCancel).not.toHaveBeenCalled();
    expect(paths()).not.toContain("/api/auth/pair/cancel");
  });

  it("starts pairing with the stored device name when there is one", async () => {
    rememberDeviceName("Living room TV");
    answer("/api/auth/pair/start", () => json(started, 201));
    await mount();
    expect(calls[0]).toEqual({
      url: "/api/auth/pair/start",
      body: { deviceLabel: "Living room TV" },
    });
  });

  it("a cancel waits for the poll in flight and cancels an approval it brought, never entering", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    const late = held();
    answer("/api/auth/pair/poll", () => late.promise);
    answer("/api/auth/pair/cancel", () => empty());
    const { onSession, onCancel } = await mount();
    await advance(5_000);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll"]);

    await click("Cancel");
    expect(onCancel).not.toHaveBeenCalled();
    expect(paths()).not.toContain("/api/auth/pair/cancel");

    await act(async () => { late.release(json({ status: "approved", username: "owner", role: "user", language: "en" })); });
    await advance(0);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll", "/api/auth/pair/cancel"]);
    expect(calls[2]!.body).toEqual({ pollToken: TOKEN });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSession).not.toHaveBeenCalled();
    expect(broadcasts).toEqual([]);
    await advance(30_000);
    expect(paths()).toHaveLength(3);
  });

  it("expiry stops polling, cancels the request and a new code starts fresh", async () => {
    answer("/api/auth/pair/start", () => json({ ...started, expiresIn: 12 }, 201), () => json({ ...started, code: "WXYZ6789", pollToken: "u".repeat(43) }, 201));
    answer("/api/auth/pair/poll", () => json({ status: "pending" }), () => json({ status: "pending" }));
    answer("/api/auth/pair/cancel", () => empty());
    await mount();
    await advance(12_000);
    expect(host.textContent).toContain("This code expired");
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll", "/api/auth/pair/poll", "/api/auth/pair/cancel"]);
    await advance(20_000);
    expect(paths()).toHaveLength(4);

    await click("Get a new code");
    await advance(0);
    expect(host.querySelector(".pair-device-code")?.textContent).toBe("WXYZ 6789");
    expect(host.textContent).toContain("5:00");
  });

  it("a denial ends the request with its own message", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll", () => json({ error: "gone", messageKey: "err.pairInvalid" }, 410));
    await mount();
    await advance(5_000);
    expect(host.textContent).toContain("The request was denied or is no longer available.");
    expect(button("Get a new code")).toBeDefined();
    expect(broadcasts).toEqual([]);
    await advance(30_000);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll"]);
  });

  it("a password sign-in in another tab wins over a later approval", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll", () => json({ error: "signed in", messageKey: "err.pairAlreadySignedIn" }, 409));
    answer("/api/auth/me", () => json({ username: "other", role: "admin" }));
    const { onSession } = await mount();
    await advance(5_000);
    expect(onSession).toHaveBeenCalledWith({ username: "other", role: "admin" });
  });

  it("when a newer sign-in holds the browser, it enters as that one and revokes its own session", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll", () => json({ status: "approved", username: "owner", role: "user", language: "en" }));
    answer("/api/auth/me", () => json({ username: "someone-else", role: "user" }));
    answer("/api/auth/pair/cancel", () => empty());
    const { onSession } = await mount();
    await advance(5_000);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll", "/api/auth/me", "/api/auth/pair/cancel"]);
    expect(onSession).toHaveBeenCalledWith({ username: "someone-else", role: "user" });
  });

  it("a cancel that fails is tried again until the server confirms it", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/cancel",
      () => json({ error: "disk full", messageKey: "err.internal" }, 500),
      () => { throw new TypeError("Failed to fetch"); },
      () => empty());
    const { onCancel } = await mount();
    await click("Cancel");
    expect(onCancel).not.toHaveBeenCalled();
    await advance(1_000);
    await advance(2_000);
    expect(paths().filter((path) => path === "/api/auth/pair/cancel")).toHaveLength(3);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("leaving the screen cancels a waiting request", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/cancel", () => empty());
    await mount();
    act(() => root.unmount());
    root = createRoot(host);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/cancel"]);
    await advance(30_000);
    expect(paths()).toHaveLength(2);
  });

  it("a start that answers after the user left is cancelled at once", async () => {
    const slow = held();
    answer("/api/auth/pair/start", () => slow.promise);
    answer("/api/auth/pair/cancel", () => empty());
    const { onCancel } = await mount();
    await click("Cancel");
    expect(onCancel).toHaveBeenCalled();
    await act(async () => { slow.release(json(started, 201)); });
    await advance(0);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/cancel"]);
    await advance(30_000);
    expect(paths()).toHaveLength(2);
  });

  it("waits out a busy server instead of giving up", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll",
      () => new Response(JSON.stringify({ error: "slow down", messageKey: "err.tooManyRequests" }), { status: 429, headers: { "content-type": "application/json", "retry-after": "9" } }),
      () => json({ status: "pending" }));
    await mount();
    await advance(5_000);
    await advance(8_999);
    expect(paths()).toHaveLength(2);
    await advance(1);
    expect(paths()).toHaveLength(3);
  });

  it("stops on a permanent source ban", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll", () => json({ error: "banned", messageKey: "err.signInBannedPermanent" }, 429));
    await mount();

    await advance(5_000);
    expect(host.textContent).toContain("Sign-in from this address is blocked.");
    expect(button("Get a new code")).toBeDefined();
    await advance(30_000);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll"]);
  });

  it("stops when a timed source ban outlives the pairing code", async () => {
    answer("/api/auth/pair/start", () => json({ ...started, expiresIn: 30 }, 201));
    answer("/api/auth/pair/poll", () => json({
      error: "banned", messageKey: "err.signInBanned", vars: { seconds: 30 },
    }, 429));
    await mount();

    await advance(5_000);
    expect(host.textContent).toContain("Sign-in from this address is blocked. Try again in 30 s.");
    expect(button("Get a new code")).toBeDefined();
    await advance(30_000);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll"]);
  });

  it("keeps the code and resumes exactly when a shorter source ban ends", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll",
      () => json({ error: "banned", messageKey: "err.signInBanned", vars: { seconds: 12 } }, 429),
      () => json({ status: "approved", username: "owner", role: "user", language: "en" }));
    answer("/api/auth/me", () => json(me));
    const { onSession } = await mount();

    await advance(5_000);
    expect(host.textContent).toContain("Sign-in from this address is blocked. Try again in 12 s.");
    expect(host.querySelector(".pair-device-code")?.textContent).toBe("ABCD 2345");

    await advance(11_999);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll"]);
    await advance(1);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll", "/api/auth/pair/poll", "/api/auth/me"]);
    expect(host.textContent).not.toContain("Try again in 12 s.");
    expect(onSession).toHaveBeenCalledWith(me);
  });

  it("stops when a timed source ban ends exactly as the code does", async () => {
    answer("/api/auth/pair/start", () => json({ ...started, expiresIn: 30 }, 201));
    // The first poll lands at 5 s, so 25 s is exactly the time the code has left.
    answer("/api/auth/pair/poll", () => json({
      error: "banned", messageKey: "err.signInBanned", vars: { seconds: 25 },
    }, 429));
    await mount();
    await advance(5_000);
    expect(button("Get a new code")).toBeDefined();
    await advance(30_000);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll"]);
  });

  it("drops the ban line on the next pending answer and on a later throttle", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll",
      () => json({ error: "banned", messageKey: "err.signInBanned", vars: { seconds: 12 } }, 429),
      () => json({ status: "pending" }),
      () => json({ error: "banned", messageKey: "err.signInBanned", vars: { seconds: 12 } }, 429),
      () => json({ error: "busy", messageKey: "err.tooManyRequests", vars: { seconds: 6 } }, 429));
    await mount();
    await advance(5_000);
    expect(host.textContent).toContain("Try again in 12 s.");
    await advance(12_000);
    expect(host.textContent).not.toContain("Try again in 12 s.");
    await advance(5_000);
    expect(host.textContent).toContain("Try again in 12 s.");
    await advance(12_000);
    expect(host.textContent).not.toContain("Try again in 12 s.");
  });

  it("ends a timed ban that names no wait like a permanent one", async () => {
    answer("/api/auth/pair/start", () => json(started, 201));
    answer("/api/auth/pair/poll", () => json({ error: "banned", messageKey: "err.signInBanned" }, 429));
    await mount();
    await advance(5_000);
    expect(button("Get a new code")).toBeDefined();
    await advance(30_000);
    expect(paths()).toEqual(["/api/auth/pair/start", "/api/auth/pair/poll"]);
  });

  it("shows a source ban from pairing start", async () => {
    answer("/api/auth/pair/start", () => json({
      error: "banned", messageKey: "err.signInBanned", vars: { seconds: 25 },
    }, 429));
    await mount();

    expect(host.textContent).toContain("Sign-in from this address is blocked. Try again in 25 s.");
    expect(host.querySelector(".pair-device-code")).toBeNull();
    expect(button("Get a new code")).toBeDefined();
  });
});
