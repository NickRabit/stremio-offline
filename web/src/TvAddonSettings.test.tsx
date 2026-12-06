import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TvAddonSettings } from "./TvAddonSettings";
import { en } from "./i18n/en";
import { cs } from "./i18n/cs";
import { setLocale } from "./i18n";
import type { Session } from "./types";

const clipboard = vi.hoisted(() => ({ copyText: vi.fn(() => Promise.resolve()) }));
vi.mock("./clipboard", () => clipboard);

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  clipboard.copyText.mockClear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = async (session: Session, restricted = false) => {
  const notify = vi.fn();
  const error = vi.fn();
  await act(async () => {
    root.render(<TvAddonSettings session={session} restricted={restricted} onNotify={notify} onError={error}/>);
    await Promise.resolve();
  });
  return { notify, error };
};

const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === label)!;

describe("TvAddonSettings", () => {
  it("keeps an issued URL tied to its target, rotates it and copies the current address", async () => {
    const selfIssue = deferred<Response>();
    let childIssues = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/users") {
        return Promise.resolve(json([{ id: "usr_00000003", username: "kid", child: true, role: "user", disabled: false }]));
      }
      if (url === "/api/tv-addon/installation" && init?.method === "POST") return selfIssue.promise;
      if (url === "/api/tv-addon/installation?childId=usr_00000003" && init?.method === "POST") {
        childIssues += 1;
        return Promise.resolve(json({ active: true, manifestUrl: `https://tv.example.test/child-${childIssues}/manifest.json` }));
      }
      return Promise.resolve(json({ active: false }));
    }));

    await render({ username: "ada", role: "admin" });
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["tvAddon.account"]}"]`)!;
    expect(select).not.toBeNull();
    expect(host.textContent).toContain(en["tvAddon.synced"]);
    expect(en["tvAddon.synced"]).toContain("account sync");
    expect(en["tvAddon.install"]).toBe("Create link");
    expect(cs["tvAddon.synced"]).toContain("Nuvio");
    expect(cs["tvAddon.synced"]).not.toContain("Niviu");

    await act(async () => { button(en["tvAddon.install"]).click(); });
    expect(select.disabled).toBe(true);
    await act(async () => {
      select.value = "usr_00000003";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      selfIssue.resolve(json({ active: true, manifestUrl: "https://tv.example.test/self/manifest.json" }));
      await Promise.resolve();
    });
    expect(host.textContent).not.toContain("https://tv.example.test/self/manifest.json");
    expect(host.textContent).toContain(en["tvAddon.inactive"]);

    await act(async () => { button(en["tvAddon.install"]).click(); await Promise.resolve(); });
    await vi.waitFor(() => expect(host.querySelector(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)).not.toBeNull());
    expect(host.querySelector<HTMLInputElement>(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)!.value)
      .toBe("https://tv.example.test/child-1/manifest.json");
    await act(async () => { button(en["common.copy"]).click(); await Promise.resolve(); });
    await vi.waitFor(() => expect(clipboard.copyText).toHaveBeenCalledWith("https://tv.example.test/child-1/manifest.json"));
    expect(host.textContent).toContain(en["tvAddon.copied"]);

    await act(async () => { button(en["tvAddon.rotate"]).click(); await Promise.resolve(); });
    await vi.waitFor(() => expect(host.querySelector<HTMLInputElement>(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)?.value)
      .toBe("https://tv.example.test/child-2/manifest.json"));
    const rotated = host.querySelector<HTMLInputElement>(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)!.value;
    expect(rotated).toBe("https://tv.example.test/child-2/manifest.json");
    expect(host.textContent).not.toContain("child-1/manifest.json");
  });

  it("shows the live link again after the password, without rotating it", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === "/api/tv-addon/installation/reveal" && method === "POST") {
        const body = JSON.parse(String(init!.body)) as { currentPassword: string; code?: string };
        if (body.currentPassword !== "secret") {
          return Promise.resolve(json({ error: "wrong", messageKey: "err.wrongCurrentPassword" }, 400));
        }
        return Promise.resolve(json({ active: true, manifestUrl: "https://tv.example.test/same/manifest.json" }));
      }
      return Promise.resolve(json({ active: true }));
    }));

    await render({ username: "ada", role: "user", twoFactor: true } as Session);
    expect(host.querySelector(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)).toBeNull();
    await act(async () => { button(en["tvAddon.reveal"]).click(); });
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-label")).toBe(en["tvAddon.revealTitle"]);
    const setValue = async (input: HTMLInputElement, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const inputs = [...dialog.querySelectorAll<HTMLInputElement>("input")];
    await setValue(inputs[0]!, "wrong");
    await setValue(inputs[1]!, "123 456");
    await act(async () => { dialog.querySelector("form")!.requestSubmit(); await Promise.resolve(); });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    expect(host.querySelector(".login-error")?.textContent).toBe(en["err.wrongCurrentPassword"]);

    await setValue(inputs[0]!, "secret");
    await act(async () => { dialog.querySelector("form")!.requestSubmit(); await Promise.resolve(); });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    const field = host.querySelector<HTMLInputElement>(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)!;
    expect(field.value).toBe("https://tv.example.test/same/manifest.json");
    expect(calls.filter((call) => call.url.endsWith("/reveal")).at(-1)!.body).toEqual({ currentPassword: "secret", code: "123456" });
    expect(calls.some((call) => call.url === "/api/tv-addon/installation" && call.method === "POST"), "nothing was rotated").toBe(false);
    expect(host.querySelector(`button[class="primary"]`)?.textContent).toContain(en["tvAddon.rotate"]);
  });

  it("has no account target for an ordinary adult and disables changes in restricted mode", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ active: true }))));
    await render({ username: "bob", role: "user" }, true);
    expect(host.querySelector(`select[aria-label="${en["tvAddon.account"]}"]`)).toBeNull();
    expect(button(en["tvAddon.rotate"]).disabled).toBe(true);
    expect(button(en["tvAddon.revoke"]).disabled).toBe(true);
  });

  it("never shows an async result after the signed-in account changes", async () => {
    const pending = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/users") return Promise.resolve(json([]));
      if (init?.method === "POST") return pending.promise;
      return Promise.resolve(json({ active: false }));
    }));
    const notify = vi.fn();
    const error = vi.fn();
    await act(async () => {
      root.render(<TvAddonSettings session={{ id: "usr_00000001", username: "ada", role: "admin" }} onNotify={notify} onError={error}/>);
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(button(en["tvAddon.install"]).disabled).toBe(false));
    await act(async () => { button(en["tvAddon.install"]).click(); });
    await act(async () => {
      root.render(<TvAddonSettings session={{ id: "usr_00000002", username: "bob", role: "user" }} onNotify={notify} onError={error}/>);
      await Promise.resolve();
    });
    await act(async () => {
      pending.resolve(json({ active: true, manifestUrl: "https://tv.example.test/old-account/manifest.json" }));
      await Promise.resolve();
    });
    expect(host.textContent).not.toContain("old-account/manifest.json");
    await vi.waitFor(() => expect(host.textContent).toContain(en["tvAddon.inactive"]));
  });
});
