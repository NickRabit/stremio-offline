import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SignInSecurity } from "./SignInSecurity";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";
import type { BanRule, SignInItem, SignInPage, SignInRules, SignInSummary } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const totals: SignInSummary["totals"] = {
  password_failed: 1234,
  factor_required: 2000,
  factor_failed: 3000,
  success: 4000,
  throttled: 5000,
  challenge_expired: 6000,
  unresolved: 7000,
};

const summary: { available: true } & SignInSummary = {
  available: true,
  from: 1_700_000_000_000,
  to: 1_700_086_400_000,
  totals,
  topSources: [{ source: "2001:db8::5", failures: 4, lastAt: 1_700_000_100_000 }],
};

const item = (id: string, overrides: Partial<SignInItem> = {}): SignInItem => ({
  id,
  at: 1_700_000_000_000,
  outcome: "password_failed",
  source: "192.0.2.1",
  typedName: "Ada",
  account: null,
  device: "Firefox on Linux",
  deviceName: null,
  newAddress: false,
  newDevice: false,
  ...overrides,
});

const firstPage = (items: SignInItem[], next?: string): { available: true } & SignInPage => ({
  available: true,
  items,
  ...(next ? { next } : {}),
});

const rulesResponse = (overrides: Partial<SignInRules> = {}): { available: true } & SignInRules => ({
  available: true,
  bans: [],
  exceptions: [],
  currentAddress: "192.0.2.1",
  canCreateBan: true,
  ...overrides,
});

const ban = (overrides: Partial<BanRule> = {}): BanRule => ({
  id: "ban-1",
  kind: "manual",
  range: "2001:db8::5/128",
  startedAt: 1_700_000_000_000,
  expiresAt: null,
  actor: "ada",
  reason: null,
  ...overrides,
});

let fetchMock: ReturnType<typeof vi.fn>;
let root: Root;
let mounted: boolean;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/sign-ins/summary") return Promise.resolve(json(summary));
    if (url.pathname === "/api/security/sign-ins") return Promise.resolve(json(firstPage([item("one")])));
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    return Promise.resolve(json({}));
  });
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  mounted = false;
});

afterEach(() => {
  if (mounted) act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const drain = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
};

const render = async (hours = 168, onError = vi.fn(), onBlock = vi.fn()) => {
  mounted = true;
  await act(async () => {
    root.render(<SignInSecurity hours={hours} onError={onError} onBlock={onBlock}/>);
    await drain();
  });
};

const click = async (button: HTMLButtonElement) => {
  await act(async () => {
    button.click();
    await drain();
  });
};

const urls = (pathname: string) => fetchMock.mock.calls
  .map(([input]) => new URL(String(input), "http://localhost"))
  .filter((url) => url.pathname === pathname);

const button = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((node) => node.textContent === text)!;

it("renders totals in the stated order and the top sources", async () => {
  await render();

  const cards = [...host.querySelectorAll(".stats-card")];
  expect(cards.map((card) => card.querySelector("small")?.textContent)).toEqual([
    en["stats.signIns.outcome.password_failed"],
    en["stats.signIns.outcome.factor_failed"],
    en["stats.signIns.outcome.throttled"],
    en["stats.signIns.outcome.unresolved"],
    en["stats.signIns.outcome.challenge_expired"],
    en["stats.signIns.outcome.factor_required"],
    en["stats.signIns.outcome.success"],
  ]);
  expect(cards.map((card) => card.querySelector("strong")?.textContent)).toEqual([
    "1,234", "3,000", "5,000", "7,000", "6,000", "2,000", "4,000",
  ]);
  expect(host.querySelector(".stats-signins-sources")?.textContent).toContain("2001:db8::5");
  expect(host.querySelector(".stats-signins-sources")?.textContent).toContain("4 failures");
  expect(host.querySelector(".stats-rules-ban-form")).toBeNull();
  expect(sourceAction("2001:db8::5").textContent).toBe(en["stats.rules.blockInSettings"]);

  const summaryUrls = urls("/api/security/sign-ins/summary");
  expect(summaryUrls).toHaveLength(1);
  expect(summaryUrls[0]!.searchParams.get("hours")).toBe("168");
});

it.each(["summary", "page"] as const)("shows only the unavailable text when the %s route is unavailable", async (route) => {
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/sign-ins/summary") {
      return Promise.resolve(json(route === "summary" ? { available: false } : summary));
    }
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    return Promise.resolve(json(route === "page" ? { available: false } : firstPage([item("one")])));
  });
  await render();

  expect(host.querySelector(".stats-signins")?.textContent).toBe(en["stats.signIns.unavailable"]);
});

it("pages by cursor and lets Newer return to the first page", async () => {
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/sign-ins/summary") return Promise.resolve(json(summary));
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    return Promise.resolve(json(url.searchParams.has("before")
      ? firstPage([item("old", { typedName: "Older" })])
      : firstPage([item("new", { typedName: "Newest" })], "c1")));
  });
  await render();

  await click(button("Older"));
  expect(urls("/api/security/sign-ins").at(-1)?.searchParams.get("before")).toBe("c1");
  expect(host.querySelector(".stats-signins-list")?.textContent).toContain("Older");
  expect(button("Older").getAttribute("aria-disabled")).toBe("true");

  await click(button("Newer"));
  expect(urls("/api/security/sign-ins").at(-1)?.searchParams.has("before")).toBe(false);
  expect(host.querySelector(".stats-signins-list")?.textContent).toContain("Newest");
});

it("drops the cursor when the outcome filter changes and omits the outcome for all results", async () => {
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/sign-ins/summary") return Promise.resolve(json(summary));
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    return Promise.resolve(json(firstPage([item("one")], url.searchParams.has("before") ? undefined : "c1")));
  });
  await render();
  await click(button("Older"));

  const select = host.querySelector(".stats-signins select") as HTMLSelectElement;
  await act(async () => {
    select.value = "factor_failed";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await drain();
  });
  const filtered = urls("/api/security/sign-ins").at(-1)!;
  expect(filtered.searchParams.get("outcome")).toBe("factor_failed");
  expect(filtered.searchParams.has("before")).toBe(false);

  await act(async () => {
    select.value = "";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await drain();
  });
  expect(urls("/api/security/sign-ins").at(-1)?.searchParams.has("outcome")).toBe(false);
});

it("filters from a top source, encodes IPv6, and clears the source", async () => {
  await render();
  await click(host.querySelector(".stats-signins-source-button") as HTMLButtonElement);

  const filtered = urls("/api/security/sign-ins").at(-1)!;
  expect(filtered.searchParams.get("source")).toBe("2001:db8::5");
  expect(String(fetchMock.mock.calls.at(-1)?.[0])).toContain("source=2001%3Adb8%3A%3A5");
  expect(host.querySelector(".stats-signins-source")?.textContent).toContain("Source: 2001:db8::5");

  await click(button("All sources"));
  expect(urls("/api/security/sign-ins").at(-1)?.searchParams.has("source")).toBe(false);
  expect(host.querySelector(".stats-signins-source")).toBeNull();
});

it("renders an attacker-controlled typed name as text", async () => {
  const typedName = "<img src=x onerror=alert(1)>";
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    return Promise.resolve(json(url.pathname.endsWith("/summary")
      ? summary
      : firstPage([item("xss", { typedName })])));
  });
  await render();

  const section = host.querySelector(".stats-signins")!;
  expect(section.textContent).toContain(typedName);
  expect(section.querySelector("img")).toBeNull();
});

it("renders a named device beside its derived description and keeps the plain form", async () => {
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    return Promise.resolve(json(url.pathname.endsWith("/summary")
      ? summary
      : firstPage([
        item("named", { deviceName: "<b>Living room TV</b>", device: "Android TV app" }),
        item("plain", { device: "Chrome · Windows" }),
      ])));
  });
  await render();

  const devices = [...host.querySelectorAll(".stats-signins-device")];
  expect(devices[0]?.textContent).toBe("“<b>Living room TV</b>” · Android TV app");
  expect(devices[0]?.querySelectorAll("bdi")).toHaveLength(2);
  expect(devices[0]?.querySelector("b")).toBeNull();
  expect(devices[1]?.textContent).toBe("Chrome · Windows");
});

it("does not render a list response after hours changes", async () => {
  const pending = new Map<number, (response: Response) => void>();
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.endsWith("/summary")) return Promise.resolve(json(summary));
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    const hours = Number(url.searchParams.get("hours"));
    return new Promise<Response>((resolve) => pending.set(hours, resolve));
  });
  await render(24);

  await act(async () => {
    root.render(<SignInSecurity hours={168} onError={vi.fn()} onBlock={vi.fn()}/>);
    await drain();
  });
  await act(async () => {
    pending.get(168)!(json(firstPage([item("second", { typedName: "Second response" })])));
    await drain();
  });
  await act(async () => {
    pending.get(24)!(json(firstPage([item("first", { typedName: "Stale response" })])));
    await drain();
  });

  expect(host.querySelector(".stats-signins-list")?.textContent).toContain("Second response");
  expect(host.querySelector(".stats-signins-list")?.textContent).not.toContain("Stale response");
});

it("drops a response after unmount without warning or reporting an error", async () => {
  let rejectPage: ((error: Error) => void) | undefined;
  const onError = vi.fn();
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    return url.pathname.endsWith("/summary")
      ? Promise.resolve(json(summary))
      : new Promise<Response>((_resolve, reject) => { rejectPage = reject; });
  });
  await render(168, onError);

  await act(async () => { root.unmount(); });
  mounted = false;
  // A late failure is the observable case: without the guard it would reach onError.
  await act(async () => {
    rejectPage!(new Error("late failure"));
    await drain();
  });

  expect(onError).not.toHaveBeenCalled();
  expect(consoleError).not.toHaveBeenCalled();
});

it("reports a rejected request", async () => {
  const onError = vi.fn();
  const failure = new Error("request failed");
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    return url.pathname.endsWith("/summary") ? Promise.resolve(json(summary)) : Promise.reject(failure);
  });
  await render(168, onError);

  expect(onError).toHaveBeenCalledWith(failure);
});

it("does not render a summary response after hours changes", async () => {
  const pending = new Map<number, (response: Response) => void>();
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    if (!url.pathname.endsWith("/summary")) return Promise.resolve(json(firstPage([item("one")])));
    return new Promise<Response>((resolve) => pending.set(Number(url.searchParams.get("hours")), resolve));
  });
  await render(24);
  await act(async () => {
    root.render(<SignInSecurity hours={168} onError={vi.fn()} onBlock={vi.fn()}/>);
    await drain();
  });
  await act(async () => {
    pending.get(168)!(json({ ...summary, topSources: [{ source: "198.51.100.2", failures: 1, lastAt: 1 }] }));
    await drain();
  });
  await act(async () => {
    pending.get(24)!(json({ ...summary, topSources: [{ source: "203.0.113.66", failures: 9, lastAt: 1 }] }));
    await drain();
  });
  const sources = host.querySelector(".stats-signins-sources")?.textContent;
  expect(sources).toContain("198.51.100.2");
  expect(sources).not.toContain("203.0.113.66");
});

it("never sends the old cursor with a new period", async () => {
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.endsWith("/summary")) return Promise.resolve(json(summary));
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    return Promise.resolve(json(firstPage([item(url.searchParams.get("before") ?? "first")], "c1")));
  });
  await render(24);
  await click(button("Older"));
  expect(urls("/api/security/sign-ins").at(-1)?.searchParams.get("before")).toBe("c1");
  const before = urls("/api/security/sign-ins").length;
  await act(async () => {
    root.render(<SignInSecurity hours={168} onError={vi.fn()} onBlock={vi.fn()}/>);
    await drain();
  });
  const after = urls("/api/security/sign-ins").slice(before);
  expect(after.length).toBeGreaterThan(0);
  for (const url of after) {
    expect(url.searchParams.get("hours")).toBe("168");
    expect(url.searchParams.has("before")).toBe(false);
  }
});

it("retains keyboard focus and ignores repeated paging while loading", async () => {
  let release: ((response: Response) => void) | undefined;
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname.endsWith("/summary")) return Promise.resolve(json(summary));
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse()));
    if (!url.searchParams.has("before")) return Promise.resolve(json(firstPage([item("first")], "c1")));
    return new Promise<Response>((resolve) => { release = resolve; });
  });
  await render();
  const older = button("Older");
  older.focus();
  await click(older);
  expect(document.activeElement).toBe(older);
  expect(older.disabled).toBe(false);
  expect(older.getAttribute("aria-disabled")).toBe("true");
  const requests = fetchMock.mock.calls.length;
  await click(older);
  expect(fetchMock.mock.calls).toHaveLength(requests);
  await act(async () => {
    release!(json(firstPage([item("second")])));
    await drain();
  });
  expect(document.activeElement).toBe(older);
});

const sourceRow = (source: string) =>
  [...host.querySelectorAll<HTMLElement>(".stats-signins-sources li")]
    .find((row) => row.textContent?.includes(source))!;

const sourceAction = (source: string) =>
  sourceRow(source).querySelectorAll<HTMLButtonElement>("button")[1]!;

it("disables an unresolved source block action and renders no block form", async () => {
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/sign-ins/summary") return Promise.resolve(json(summary));
    if (url.pathname === "/api/security/sign-ins") return Promise.resolve(json(firstPage([item("one")])));
    if (url.pathname === "/api/security/rules") {
      return Promise.resolve(json(rulesResponse({ currentAddress: null, canCreateBan: false })));
    }
    return Promise.resolve(json({}));
  });
  await render();

  expect(host.querySelector(".stats-rules-ban-form")).toBeNull();
  expect(sourceAction("2001:db8::5").textContent).toBe(en["stats.rules.blockInSettings"]);
  expect(sourceAction("2001:db8::5").disabled).toBe(true);
});

it("asks to block a source in Settings and renders no block form", async () => {
  const onBlock = vi.fn();
  await render(168, vi.fn(), onBlock);
  await click(sourceAction("2001:db8::5"));

  expect(onBlock).toHaveBeenCalledWith("2001:db8::5");
  expect(host.querySelector(".stats-rules-ban-form")).toBeNull();
});

it("unblocks an exact host ban but not a containing CIDR ban", async () => {
  const ipv6 = "2001:db8::5";
  const ipv4 = "198.51.100.8";
  const exact = ban({ id: "exact", range: `${ipv6}/128` });
  const containing = ban({ id: "network", range: "198.51.100.0/24" });
  const confirmMock = vi.fn()
    .mockReturnValueOnce(false)
    .mockReturnValue(true);
  vi.stubGlobal("confirm", confirmMock);
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/sign-ins/summary") {
      return Promise.resolve(json({
        ...summary,
        topSources: [
          { source: ipv6, failures: 4, lastAt: 1_700_000_100_000 },
          { source: ipv4, failures: 2, lastAt: 1_700_000_200_000 },
        ],
      }));
    }
    if (url.pathname === "/api/security/sign-ins") return Promise.resolve(json(firstPage([item("one")])));
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse({ bans: [exact, containing] })));
    if (url.pathname === "/api/security/bans/exact" && init?.method === "DELETE") {
      return Promise.resolve(json({ removed: exact, overlapping: [] }));
    }
    return Promise.resolve(json({}));
  });
  await render();

  expect(sourceRow(ipv6).querySelector(".stats-signins-badge")?.textContent).toBe(en["stats.rules.blocked"]);
  expect(sourceAction(ipv6).textContent).toBe(en["stats.rules.unblock"]);
  expect(sourceRow(ipv4).querySelector(".stats-signins-badge")).toBeNull();
  expect(sourceAction(ipv4).textContent).toBe(en["stats.rules.blockInSettings"]);

  await click(sourceAction(ipv6));
  expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "DELETE")).toBe(false);

  await click(sourceAction(ipv6));
  const deletion = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "DELETE");
  expect(String(deletion?.[0])).toBe("/api/security/bans/exact");
  expect(confirmMock).toHaveBeenCalledWith(en["stats.rules.removeBanConfirm"].replace("{range}", `${ipv6}/128`));
  expect(urls("/api/security/rules").length).toBeGreaterThan(1);
});

it("renders no rules or source actions when rules are unavailable", async () => {
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/sign-ins/summary") return Promise.resolve(json(summary));
    if (url.pathname === "/api/security/sign-ins") return Promise.resolve(json(firstPage([item("one")])));
    if (url.pathname === "/api/security/rules") return Promise.resolve(json({ available: false }));
    return Promise.resolve(json({}));
  });
  await render();

  expect(host.querySelector(".stats-rules-list")).toBeNull();
  expect(host.querySelector(".stats-rules-ban-form")).toBeNull();
  expect(sourceRow("2001:db8::5").querySelectorAll("button")).toHaveLength(1);
});

it("drops a rules answer that arrives after the section closed", async () => {
  let release!: (response: Response) => void;
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/sign-ins/summary") return Promise.resolve(json(summary));
    if (url.pathname === "/api/security/sign-ins") return Promise.resolve(json(firstPage([item("one")])));
    if (url.pathname === "/api/security/rules") return new Promise<Response>((resolve) => { release = resolve; });
    return Promise.resolve(json({}));
  });
  const onError = vi.fn();
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await render(168, onError);
  act(() => root.unmount());
  mounted = false;
  await act(async () => { release(json({ error: "late" }, 500)); await drain(); });
  expect(onError).not.toHaveBeenCalled();
  expect(errors).not.toHaveBeenCalled();
});

it("unblocking every exact ban of a host neither reports them as still blocking nor skips the reload on a partial failure", async () => {
  const source = "2001:db8::5";
  const auto = ban({ id: "auto", kind: "auto", range: `${source}/128` });
  const manual = ban({ id: "manual", range: `${source}/128` });
  const network = ban({ id: "network", range: "2001:db8::/64" });
  vi.stubGlobal("confirm", vi.fn(() => true));
  const onError = vi.fn();
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/sign-ins/summary") {
      return Promise.resolve(json({ ...summary, topSources: [{ source, failures: 4, lastAt: 1_700_000_100_000 }] }));
    }
    if (url.pathname === "/api/security/sign-ins") return Promise.resolve(json(firstPage([item("one")])));
    if (url.pathname === "/api/security/rules") return Promise.resolve(json(rulesResponse({ bans: [auto, manual, network] })));
    // Each answer lists the other exact ban, which is being removed at the same moment.
    if (url.pathname === "/api/security/bans/auto" && init?.method === "DELETE") {
      return Promise.resolve(json({ removed: auto, overlapping: [manual, network] }));
    }
    if (url.pathname === "/api/security/bans/manual" && init?.method === "DELETE") {
      return Promise.resolve(json({ error: "gone", messageKey: "err.signInRuleNotFound" }, 404));
    }
    return Promise.resolve(json({}));
  });
  await render(168, onError);
  const before = urls("/api/security/rules").length;
  const unblock = [...host.querySelectorAll<HTMLButtonElement>(".stats-signins-sources button")]
    .find((node) => node.textContent === en["stats.rules.unblock"])!;
  await click(unblock);
  expect(urls("/api/security/rules").length).toBeGreaterThan(before);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(host.querySelector(".notice[role='status']")?.textContent).toBe(en["stats.rules.stillBlocked"]
    .replace("{range}", `${source}/128`).replace("{ranges}", "2001:db8::/64"));
});
