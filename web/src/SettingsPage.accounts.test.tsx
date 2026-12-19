import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setLocale } from "./i18n";
import type { Session, Settings as AppSettings } from "./types";

const editor = vi.hoisted(() => ({ onAccountsChanged: undefined as undefined | (() => void) }));
// The account editor itself is tested on its own; here only what the settings page does when it
// reports a change.
vi.mock("./UserManager", () => ({
  UserManager: (props: { onAccountsChanged?: () => void }) => {
    editor.onAccountsChanged = props.onAccountsChanged;
    return null;
  },
}));

const { SettingsPage } = await import("./SettingsPage");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/auth/me")) return Promise.resolve(json({ username: "admin", role: "admin" }));
    return Promise.resolve(json({}));
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("reloads the personal settings when the account editor changes an account", async () => {
  // An administrator may edit their own away-from-home limit there; the playback section must
  // not keep showing the old one.
  sessionStorage.setItem("stremio-offline-settings-tab", "users");
  const onAccountSettingsChanged = vi.fn();
  await act(async () => {
    root.render(<SettingsPage build={null} settings={{ uiLanguage: "en" } as AppSettings} search={null}
      onSearch={vi.fn()} languages={[{ code: "en", name: "English" }]} libraries={[]} addons={[]}
      session={{ username: "admin", role: "admin" } as Session} onSession={vi.fn()} onSave={vi.fn(() => Promise.resolve())} sourceProfiles={null}
      onImported={vi.fn(() => Promise.resolve())} onLibrariesChanged={vi.fn()} onAddonsChanged={vi.fn(() => Promise.resolve())}
      onAccountSettingsChanged={onAccountSettingsChanged} onNotify={vi.fn()} onError={vi.fn()}/>);
  });
  expect(editor.onAccountsChanged).toBeTypeOf("function");

  await act(async () => { editor.onAccountsChanged!(); });

  expect(onAccountSettingsChanged).toHaveBeenCalledTimes(1);
});
