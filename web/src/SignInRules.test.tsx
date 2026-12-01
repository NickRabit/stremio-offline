import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SignInRules } from "./SignInRules";
import { localeTag, setLocale } from "./i18n";
import { en } from "./i18n/en";
import type { AllowEntry, BanRule, SignInRules as SignInRulesValue } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const rules = (overrides: Partial<SignInRulesValue> = {}): SignInRulesValue => ({
  bans: [],
  exceptions: [],
  currentAddress: "192.0.2.1",
  canCreateBan: true,
  ...overrides,
});

const ban = (overrides: Partial<BanRule> = {}): BanRule => ({
  id: "ban-1",
  kind: "manual",
  range: "203.0.113.1/32",
  startedAt: 1_700_000_000_000,
  expiresAt: null,
  actor: "ada",
  reason: null,
  ...overrides,
});

const exception = (overrides: Partial<AllowEntry> = {}): AllowEntry => ({
  id: "allow-1",
  range: "192.0.2.0/24",
  createdAt: 1_700_000_000_000,
  actor: "ada",
  seeded: false,
  ...overrides,
});

function Harness({ value, onChanged, onError }: {
  value: SignInRulesValue;
  onChanged: () => void;
  onError: (error: unknown) => void;
}) {
  const [draftRange, setDraftRange] = useState("");
  const [notice, setNotice] = useState<{ range: string; ranges: string } | null>(null);
  const reasonRef = useRef<HTMLInputElement>(null);
  return <SignInRules rules={value} draftRange={draftRange} onDraftRange={setDraftRange}
    reasonRef={reasonRef} notice={notice} onNotice={setNotice} onChanged={onChanged} onError={onError}/>;
}

let fetchMock: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/bans") {
      const body = JSON.parse(String(init?.body)) as Partial<BanRule>;
      return Promise.resolve(json(ban({ id: "created", ...body }), 201));
    }
    if (url.pathname === "/api/security/exceptions" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { range: string };
      return Promise.resolve(json(exception({ id: "created", range: body.range }), 201));
    }
    if (url.pathname.startsWith("/api/security/exceptions/") && init?.method === "DELETE") {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(json({}));
  });
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const flush = async () => { await act(async () => { await new Promise((done) => setTimeout(done, 0)); }); };

const render = async (value: SignInRulesValue, onChanged = vi.fn(), onError = vi.fn()) => {
  await act(async () => {
    root.render(<Harness value={value} onChanged={onChanged} onError={onError}/>);
    await Promise.resolve();
  });
};

const labelControl = <T extends HTMLElement>(text: string, index = 0) => {
  const label = [...host.querySelectorAll("label")].filter((node) => node.textContent?.trim() === text)[index];
  expect(label, `"${text}" label is on screen`).toBeTruthy();
  return label!.control as T;
};

const setControl = async (control: HTMLInputElement | HTMLSelectElement, value: string) => {
  const prototype = control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!;
  await act(async () => {
    setter.call(control, value);
    control.dispatchEvent(new Event(control instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};

const submit = async (form: HTMLFormElement) => {
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  await flush();
};

it("renders automatic and manual bans with timed and permanent labels, plus seeded exceptions", async () => {
  const timed = 1_800_000_000_000;
  await render(rules({
    bans: [
      ban({ id: "auto", kind: "auto", range: "198.51.100.0/24", expiresAt: timed, reason: "Probe" }),
      ban({ id: "manual", kind: "manual", range: "203.0.113.1/32", expiresAt: null }),
    ],
    exceptions: [exception({ seeded: true })],
  }));

  const rows = host.querySelectorAll(".stats-rules-list:not(.stats-rules-exceptions) li");
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain("198.51.100.0/24");
  expect(rows[0].textContent).toContain(en["stats.rules.auto"]);
  expect(rows[0].textContent).toContain(new Date(timed).toLocaleString(localeTag()));
  expect(rows[1].textContent).toContain("203.0.113.1/32");
  expect(rows[1].textContent).toContain(en["stats.rules.manual"]);
  expect(rows[1].textContent).toContain(en["stats.rules.permanent"]);
  expect(host.querySelector(".stats-rules-exceptions .stats-signins-badge")?.textContent)
    .toBe(en["stats.rules.seeded"]);
});

it("adds a trimmed day ban and reloads, while a failure keeps both inputs", async () => {
  const onChanged = vi.fn();
  const onError = vi.fn();
  const failure = new Error("ban failed");
  let fail = false;
  fetchMock.mockImplementation((_input: RequestInfo | URL, init?: RequestInit) =>
    fail ? Promise.reject(failure) : Promise.resolve(json(ban({ id: "created" }), 201)));
  await render(rules(), onChanged, onError);

  const range = labelControl<HTMLInputElement>(en["stats.rules.range"], 0);
  const reason = labelControl<HTMLInputElement>(en["stats.rules.reasonLabel"]);
  const form = host.querySelector<HTMLFormElement>(".stats-rules-ban-form")!;
  await setControl(range, " 203.0.113.20 ");
  await setControl(reason, "Repeated guesses");
  await submit(form);

  const request = fetchMock.mock.calls.find(([input]) => String(input) === "/api/security/bans")
    ?? fetchMock.mock.calls[0];
  expect(JSON.parse(String((request[1] as RequestInit).body))).toEqual({
    range: "203.0.113.20",
    duration: "day",
    reason: "Repeated guesses",
  });
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(range.value).toBe("");
  expect(reason.value).toBe("");

  fail = true;
  await setControl(range, "198.51.100.7");
  await setControl(reason, "Still needed");
  await submit(form);
  expect(onError).toHaveBeenCalledWith(failure);
  expect(range.value).toBe("198.51.100.7");
  expect(reason.value).toBe("Still needed");
});

it("shows overlapping bans after removal and sends nothing when removal is declined", async () => {
  const removed = ban({ id: "removed", range: "203.0.113.1/32" });
  const overlapping = ban({ id: "network", kind: "auto", range: "203.0.113.0/24" });
  const confirmMock = vi.fn()
    .mockReturnValueOnce(false)
    .mockReturnValue(true);
  vi.stubGlobal("confirm", confirmMock);
  const onChanged = vi.fn();
  fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/security/bans/removed" && init?.method === "DELETE") {
      return Promise.resolve(json({ removed, overlapping: [overlapping] }));
    }
    return Promise.resolve(json({}));
  });
  await render(rules({ bans: [removed] }), onChanged);

  const remove = host.querySelector<HTMLButtonElement>(".stats-rules-list .stats-rules-remove")!;
  await act(async () => { remove.click(); await flush(); });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onChanged).not.toHaveBeenCalled();

  await act(async () => { remove.click(); await flush(); });
  expect(fetchMock).toHaveBeenCalledWith("/api/security/bans/removed", expect.objectContaining({ method: "DELETE" }));
  expect(onChanged).toHaveBeenCalledTimes(1);
  expect(host.querySelector("[role='status']")?.textContent).toContain("203.0.113.1/32");
  expect(host.querySelector("[role='status']")?.textContent).toContain("203.0.113.0/24");
});

it("renders an administrator-entered reason as text", async () => {
  const reason = "<img src=x onerror=alert(1)>";
  await render(rules({ bans: [ban({ reason })] }));

  expect(host.textContent).toContain(reason);
  expect(host.querySelector("bdi")?.textContent).toBe(reason);
  expect(host.querySelector("img")).toBeNull();
});

it("adds and removes exceptions", async () => {
  const existing = exception({ id: "existing", seeded: true });
  vi.stubGlobal("confirm", vi.fn(() => true));
  const onChanged = vi.fn();
  await render(rules({ exceptions: [existing] }), onChanged);

  const range = labelControl<HTMLInputElement>(en["stats.rules.range"], 1);
  await setControl(range, " 2001:db8:abcd::/48 ");
  await submit(host.querySelectorAll<HTMLFormElement>(".stats-rules-form")[1]);

  expect(fetchMock).toHaveBeenCalledWith("/api/security/exceptions", expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ range: "2001:db8:abcd::/48" }),
  }));
  expect(range.value).toBe("");
  expect(onChanged).toHaveBeenCalledTimes(1);

  const remove = host.querySelector<HTMLButtonElement>(".stats-rules-exceptions .stats-rules-remove")!;
  await act(async () => { remove.click(); await flush(); });
  expect(fetchMock).toHaveBeenCalledWith("/api/security/exceptions/existing", expect.objectContaining({ method: "DELETE" }));
  expect(onChanged).toHaveBeenCalledTimes(2);
});

it("sends one ban when the form is submitted twice before it re-renders", async () => {
  let release!: (response: Response) => void;
  fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { release = resolve; }));
  await render(rules());
  await setControl(labelControl<HTMLInputElement>("Address or range"), "203.0.113.9");
  await setControl(labelControl<HTMLInputElement>("Reason"), "noise");
  const form = host.querySelector<HTMLFormElement>(".stats-rules-ban-form")!;
  await act(async () => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
  expect(fetchMock.mock.calls.filter(([input]) => String(input).includes("/api/security/bans"))).toHaveLength(1);
  await act(async () => { release(json(ban({ id: "created" }), 201)); await Promise.resolve(); });
});

it("keeps every remove button disabled while the list is being read again", async () => {
  await act(async () => {
    root.render(<SignInRules rules={rules({ bans: [ban()], exceptions: [exception()] })} draftRange="" onDraftRange={vi.fn()}
      reasonRef={{ current: null }} notice={null} onNotice={vi.fn()} onChanged={vi.fn()} onError={vi.fn()} reloading/>);
  });
  const removes = [...host.querySelectorAll<HTMLButtonElement>(".stats-rules-remove")];
  expect(removes.length).toBe(2);
  expect(removes.every((node) => node.disabled)).toBe(true);
});
