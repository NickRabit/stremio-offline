import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TwoFactorRequirement } from "./TwoFactorRequirement";
import { setLocale } from "./i18n";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const drain = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
};

const render = async (onError = vi.fn(), restricted = false) => {
  await act(async () => {
    root.render(<TwoFactorRequirement restricted={restricted} onError={onError}/>);
    await drain();
  });
};

const checkbox = () =>
  host.querySelector<HTMLInputElement>('input[aria-label="Require two-factor sign-in for administrators"]')!;

it("loads and saves the administrator requirement", async () => {
  const writes: Array<{ url: string; method: string; body: unknown }> = [];
  fetchMock.mockImplementation((url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET") === "GET") return Promise.resolve(json({ required: false }));
    writes.push({ url, method: init!.method!, body: init!.body ? JSON.parse(String(init!.body)) : undefined });
    return Promise.resolve(json({ required: true }));
  });
  await render();

  expect(checkbox().checked).toBe(false);
  expect(checkbox().disabled).toBe(false);
  await act(async () => {
    checkbox().click();
    await drain();
  });

  expect(writes).toEqual([{ url: "/api/users/two-factor-requirement", method: "PUT", body: { required: true } }]);
  expect(checkbox().checked).toBe(true);
});

it("puts a refused change back and reports the error", async () => {
  const onError = vi.fn();
  fetchMock.mockImplementation((_url: string, init?: RequestInit) => Promise.resolve(
    (init?.method ?? "GET") === "GET"
      ? json({ required: false })
      : json({ error: "Turn on two-factor sign-in for your own account first.", messageKey: "err.twoFactorSelfFirst" }, 409),
  ));
  await render(onError);

  await act(async () => {
    checkbox().click();
    await drain();
  });

  expect(checkbox().checked).toBe(false);
  expect(onError).toHaveBeenCalledTimes(1);
});

it("is disabled in restricted mode", async () => {
  fetchMock.mockImplementation(() => Promise.resolve(json({ required: true })));
  await render(vi.fn(), true);
  expect(checkbox().checked).toBe(true);
  expect(checkbox().disabled).toBe(true);
});
