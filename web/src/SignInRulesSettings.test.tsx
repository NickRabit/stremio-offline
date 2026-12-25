import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SignInAttemptsSettings, SignInRulesSettings } from "./SignInRulesSettings";
import { announceSignInRulesChanged } from "./SignInRules";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";
import { openSettingsSection, takePendingBlockRange } from "./settings-sections";
import type { SignInRules } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const rulesResponse = (overrides: Partial<SignInRules> = {}): { available: true } & SignInRules => ({
  available: true,
  bans: [],
  exceptions: [],
  currentAddress: "192.0.2.1",
  canCreateBan: true,
  ...overrides,
});

let fetchMock: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLDivElement;
const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  sessionStorage.clear();
  takePendingBlockRange();
  fetchMock = vi.fn(() => Promise.resolve(json(rulesResponse())));
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  takePendingBlockRange();
  if (originalScrollIntoView) {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: originalScrollIntoView });
  } else {
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const drain = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
};

const render = async (onError = vi.fn()) => {
  await act(async () => {
    root.render(<SignInRulesSettings onError={onError}/>);
    await drain();
  });
};

const formInputs = () => [...host.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(
  ".stats-rules-ban-form input, .stats-rules-ban-form select, .stats-rules-ban-form button",
)];

it("says when sign-in rules are unavailable", async () => {
  fetchMock.mockImplementation(() => Promise.resolve(json({ available: false })));
  await render();
  expect(host.textContent).toBe(en["stats.signIns.unavailable"]);
});

it("disables the block form when the current address cannot be resolved", async () => {
  fetchMock.mockImplementation(() => Promise.resolve(json(rulesResponse({ currentAddress: null, canCreateBan: false }))));
  await render();

  expect(host.textContent).toContain(en["stats.rules.unresolved"]);
  expect(formInputs().length).toBeGreaterThan(0);
  expect(formInputs().every((control) => control.disabled)).toBe(true);
});

it("takes a pending block range on mount and focuses the reason field after the rules load", async () => {
  const source = "2001:db8::5";
  const scrollIntoView = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
  openSettingsSection("security", { blockRange: source });

  await render();

  const range = host.querySelector<HTMLInputElement>(".stats-rules-ban-form input")!;
  const reason = host.querySelector<HTMLInputElement>(".stats-rules-ban-form input[maxlength='200']")!;
  expect(range.value).toBe(source);
  expect(document.activeElement).toBe(reason);
  expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
  expect(takePendingBlockRange()).toBeNull();
});

it("takes a block range from a settings event while mounted", async () => {
  const source = "198.51.100.8";
  await render();

  await act(async () => {
    openSettingsSection("security", { blockRange: source });
    await drain();
  });

  expect(host.querySelector<HTMLInputElement>(".stats-rules-ban-form input")?.value).toBe(source);
  expect(document.activeElement).toBe(host.querySelector(".stats-rules-ban-form input[maxlength='200']"));
});

it("confirms an added exception, so an earlier refusal does not stay on screen", async () => {
  const onNotify = vi.fn();
  await act(async () => { root.render(<SignInRulesSettings onError={vi.fn()} onNotify={onNotify}/>); await drain(); });
  const forms = host.querySelectorAll<HTMLFormElement>("form.stats-rules-form");
  const form = forms[forms.length - 1]!;
  fetchMock.mockImplementation((_input: unknown, init?: RequestInit) => Promise.resolve(json(init?.method === "POST"
    ? { id: "x", range: "203.0.113.7/32", createdAt: 1, actor: "a", seeded: false } : rulesResponse())));
  await act(async () => { form.requestSubmit(); await drain(); });
  expect(onNotify).toHaveBeenCalledWith(en["settings.saved"]);
});

const attemptsFetch = (source: string) => (input: RequestInfo | URL) => {
  const url = new URL(String(input), "http://localhost");
  if (url.pathname === "/api/security/sign-ins/summary") {
    return Promise.resolve(json({
      available: true, from: 1_700_000_000_000, to: 1_700_086_400_000,
      totals: { password_failed: 1, factor_required: 0, factor_failed: 0, success: 0, throttled: 0, challenge_expired: 0, unresolved: 0 },
      topSources: [{ source, failures: 1, lastAt: 1_700_000_100_000 }],
    }));
  }
  if (url.pathname === "/api/security/sign-ins") return Promise.resolve(json({ available: true, items: [] }));
  return Promise.resolve(json(rulesResponse({ currentAddress: source })));
};

const renderSecurity = async () => {
  await act(async () => {
    root.render(<><SignInAttemptsSettings onError={vi.fn()}/><SignInRulesSettings onError={vi.fn()}/></>);
    await drain();
  });
  await act(async () => { await drain(); });
};

it("fills the block form on the same page from an attempt source", async () => {
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  const source = "2001:db8::5";
  fetchMock.mockImplementation(attemptsFetch(source));
  await renderSecurity();
  expect(host.querySelector(".sign-in-attempts-settings .stats-signins")).not.toBeNull();

  const block = [...host.querySelectorAll<HTMLButtonElement>(".stats-signins-sources button")]
    .find((button) => button.textContent === en["stats.rules.blockInSettings"]);
  expect(block, "the attempts card offers Block").toBeTruthy();
  await act(async () => { block!.click(); await drain(); });
  await act(async () => { await drain(); });
  const inputs = [...host.querySelectorAll<HTMLInputElement>(".sign-in-rules-settings input")];
  expect(inputs.some((input) => input.value === source), "the rules form holds the address").toBe(true);
});

it("shows a new block in the attempts card once the rules card announces it", async () => {
  const source = "192.0.2.9";
  let banned = false;
  const base = attemptsFetch(source);
  fetchMock.mockImplementation((input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/rules" && banned) {
      return Promise.resolve(json(rulesResponse({
        bans: [{ id: "ban_1", kind: "manual", range: `${source}/32`, startedAt: 1, expiresAt: null, actor: null, reason: "test" }],
      })));
    }
    return base(input);
  });
  await renderSecurity();
  const badge = () => host.querySelector(".sign-in-attempts-settings .stats-signins-sources .stats-signins-badge");
  expect(badge()).toBeNull();
  banned = true;
  await act(async () => { announceSignInRulesChanged(); await drain(); });
  await act(async () => { await drain(); });
  expect(badge()?.textContent).toBe(en["stats.rules.blocked"]);
});

it("offers the sign-in periods from the last hour up to 90 days", async () => {
  fetchMock.mockImplementation(attemptsFetch("192.0.2.9"));
  await renderSecurity();
  const labels = [...host.querySelectorAll(".sign-in-attempts-settings .stats-periods button")].map((button) => button.textContent);
  expect(labels).toEqual([en["stats.period.hour"], en["stats.period.day"], en["stats.period.week"], en["stats.period.month"], en["stats.period.quarter"]]);
});

it("keeps a half-typed reason when another card on the page changes the rules", async () => {
  fetchMock.mockImplementation(attemptsFetch("192.0.2.9"));
  await renderSecurity();
  const reason = () => host.querySelector<HTMLInputElement>(".sign-in-rules-settings input[maxlength='200']")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(reason(), "too many tries"); reason().dispatchEvent(new Event("input", { bubbles: true })); });
  expect(reason().value).toBe("too many tries");
  await act(async () => { announceSignInRulesChanged(); await drain(); });
  await act(async () => { await drain(); });
  expect(reason().value).toBe("too many tries");
});

it("keeps a half-typed reason when the rules cannot be read again", async () => {
  fetchMock.mockImplementation(attemptsFetch("192.0.2.9"));
  await renderSecurity();
  const reason = () => host.querySelector<HTMLInputElement>(".sign-in-rules-settings input[maxlength='200']")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { setter.call(reason(), "too many tries"); reason().dispatchEvent(new Event("input", { bubbles: true })); });
  fetchMock.mockImplementation(async () => json({ error: "offline" }, 502));
  await act(async () => { announceSignInRulesChanged(); await drain(); });
  await act(async () => { await drain(); });
  expect(reason()?.value).toBe("too many tries");
  expect(host.querySelector(".sign-in-rules-settings .settings-load"), "and says the rules may be old").not.toBeNull();
});
