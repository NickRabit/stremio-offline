import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ConfirmHost } from "./confirm-dialog";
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

const render = async (session: Session, restricted = false, props: {
  child?: { id: string; username: string };
  variant?: "section" | "embedded";
  onRevealOpenChange?: (open: boolean) => void;
} = {}) => {
  const notify = vi.fn();
  const error = vi.fn();
  await act(async () => {
    root.render(<><TvAddonSettings session={session} restricted={restricted} onNotify={notify} onError={error} {...props}/><ConfirmHost/></>);
    await Promise.resolve();
  });
  return { notify, error };
};

const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === label)!;

const question = () => document.querySelector<HTMLElement>(".confirm-overlay");
const answer = async (label: string) => {
  await vi.waitFor(() => expect(question()).not.toBeNull());
  await act(async () => {
    [...question()!.querySelectorAll("button")].find((candidate) => candidate.textContent === label)!.click();
    await Promise.resolve();
  });
};

describe("TvAddonSettings", () => {
  it("asks before a link every TV uses is replaced or removed, and leaves it alone on no", async () => {
    const changes: string[] = [];
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method && init.method !== "GET") changes.push(init.method);
      return Promise.resolve(json({ active: init?.method !== "DELETE" }));
    }));
    await render({ username: "ada", role: "admin" });
    await vi.waitFor(() => expect(button(en["tvAddon.rotate"])).toBeDefined());

    await act(async () => { button(en["tvAddon.rotate"]).click(); });
    expect(question()?.textContent).toContain("Replace this link?");
    await answer(en["common.cancel"]);
    await act(async () => { button(en["tvAddon.revoke"]).click(); });
    expect(question()?.textContent).toContain("Remove this link?");
    await answer(en["common.cancel"]);
    expect(changes).toEqual([]);
    expect(question()).toBeNull();

    await act(async () => { button(en["tvAddon.revoke"]).click(); });
    await answer(en["tvAddon.revoke"]);
    await vi.waitFor(() => expect(host.textContent).toContain(en["tvAddon.inactive"]));
    expect(changes).toEqual(["DELETE"]);
  });

  it("drops an answer given after the section is gone, also when the link was just replaced", async () => {
    const changes: string[] = [];
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method && init.method !== "GET") changes.push(init.method);
      return Promise.resolve(json({ active: true, manifestUrl: "https://tv.example.test/new/manifest.json" }));
    }));
    await render({ username: "ada", role: "admin" });
    await vi.waitFor(() => expect(button(en["tvAddon.rotate"])).toBeDefined());
    await act(async () => { button(en["tvAddon.rotate"]).click(); });
    await answer(en["tvAddon.rotate"]);
    await vi.waitFor(() => expect(button(en["tvAddon.revoke"]).disabled).toBe(false));
    await act(async () => { button(en["tvAddon.revoke"]).click(); });
    await act(async () => { root.render(<>{null}<ConfirmHost/></>); });
    await answer(en["tvAddon.revoke"]);
    expect(changes).toEqual(["POST"]);
  });

  it("drops an answer given after another account took the page over", async () => {
    const changes: string[] = [];
    vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method && init.method !== "GET") changes.push(init.method);
      return Promise.resolve(json({ active: true }));
    }));
    await render({ id: "usr_00000001", username: "ada", role: "admin" } as Session);
    await vi.waitFor(() => expect(button(en["tvAddon.revoke"])).toBeDefined());
    await act(async () => { button(en["tvAddon.revoke"]).click(); });
    await render({ id: "usr_00000002", username: "bob", role: "user" } as Session);
    await answer(en["tvAddon.revoke"]);
    expect(changes).toEqual([]);
  });

  it("keeps a child's issued URL tied to the child and names the child in its status", async () => {
    let childIssues = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/tv-addon/installation") throw new Error("the child target must be sent");
      if (url === "/api/tv-addon/installation?childId=usr_00000003" && init?.method === "POST") {
        childIssues += 1;
        return Promise.resolve(json({ active: true, manifestUrl: `https://tv.example.test/child-${childIssues}/manifest.json` }));
      }
      return Promise.resolve(json({ active: false }));
    }));

    await render({ username: "ada", role: "admin" }, false, { child: { id: "usr_00000003", username: "kid" } });
    expect(host.querySelector("select")).toBeNull();
    expect(host.textContent).toContain(en["tvAddon.synced"]);
    expect(en["tvAddon.synced"]).toContain("account sync");
    expect(en["tvAddon.install"]).toBe("Create link");
    expect(cs["tvAddon.synced"]).toContain("Nuvio");
    expect(cs["tvAddon.synced"]).not.toContain("Niviu");

    await act(async () => { button(en["tvAddon.install"]).click(); });
    await vi.waitFor(() => expect(host.querySelector(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)).not.toBeNull());
    expect(host.textContent).toContain("Link active for kid");
    expect(host.querySelector<HTMLInputElement>(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)!.value)
      .toBe("https://tv.example.test/child-1/manifest.json");
    await act(async () => { button(en["common.copy"]).click(); await Promise.resolve(); });
    await vi.waitFor(() => expect(clipboard.copyText).toHaveBeenCalledWith("https://tv.example.test/child-1/manifest.json"));
    expect(host.textContent).toContain(en["tvAddon.copied"]);

    await act(async () => { button(en["tvAddon.rotate"]).click(); await Promise.resolve(); });
    await answer(en["tvAddon.rotate"]);
    await vi.waitFor(() => expect(host.querySelector<HTMLInputElement>(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)?.value)
      .toBe("https://tv.example.test/child-2/manifest.json"));
    const rotated = host.querySelector<HTMLInputElement>(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)!.value;
    expect(rotated).toBe("https://tv.example.test/child-2/manifest.json");
    expect(host.textContent).not.toContain("child-1/manifest.json");
  });

  it("renders as a user-editor section when embedded", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ active: false }))));
    await render({ username: "ada", role: "admin" }, false, {
      child: { id: "usr_00000003", username: "kid" },
      variant: "embedded",
    });
    const section = host.querySelector(".panel.settings-section.tv-addon-section");
    expect(section).toBeNull();
    const embedded = host.querySelector(".user-edit-section.tv-addon-child")!;
    expect(embedded).not.toBeNull();
    expect(embedded.querySelector("h3")?.textContent).toBe(en["tvAddon.title"]);
    expect(embedded.querySelector("p")?.textContent).toBe(en["users.tvAddonHint"]);
  });

  it("shows the live link again after the password, without rotating it", async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const revealStates: boolean[] = [];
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

    await render({ username: "ada", role: "user", twoFactor: true } as Session, false, {
      onRevealOpenChange: (open) => revealStates.push(open),
    });
    expect(host.querySelector(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)).toBeNull();
    await act(async () => { button(en["tvAddon.reveal"]).click(); });
    expect(revealStates.at(-1)).toBe(true);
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
    expect(revealStates.at(-1)).toBe(false);
    const field = host.querySelector<HTMLInputElement>(`input[aria-label="${en["tvAddon.manifestUrl"]}"]`)!;
    expect(field.value).toBe("https://tv.example.test/same/manifest.json");
    expect(calls.filter((call) => call.url.endsWith("/reveal")).at(-1)!.body).toEqual({ currentPassword: "secret", code: "123456" });
    expect(calls.some((call) => call.url === "/api/tv-addon/installation" && call.method === "POST"), "nothing was rotated").toBe(false);
    expect(host.querySelector(`button[class="primary"]`)?.textContent).toContain(en["tvAddon.rotate"]);
  });

  it("has no account target and disables changes in restricted mode", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({ active: true }))));
    await render({ username: "bob", role: "user" }, true);
    expect(host.querySelector("select")).toBeNull();
    expect(button(en["tvAddon.rotate"]).disabled).toBe(true);
    expect(button(en["tvAddon.revoke"]).disabled).toBe(true);
  });

  it("never shows an async result after the signed-in account changes", async () => {
    const pending = deferred<Response>();
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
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
