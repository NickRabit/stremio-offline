import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddonManager } from "./AddonManager";
import { api } from "./api";
import { HomeLayoutSettings } from "./HomeLayoutSettings";
import { LibraryManager } from "./LibraryManager";
import { NotificationChannelSettings, NotificationSettings } from "./NotificationSettings";
import { setLocale } from "./i18n";
import { TraktAccountCard } from "./ConnectedServices";
import { TraktSettings } from "./SettingsPage";
import { TvAddonSettings } from "./TvAddonSettings";
import { UserManager } from "./UserManager";
import { en } from "./i18n/en";

let host: HTMLDivElement;
let root: Root;
const onError = vi.fn();
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const retry = () => [...host.querySelectorAll("button")].find((button) => button.textContent === en["common.retry"]);

beforeEach(() => {
  setLocale("en");
  onError.mockClear();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); });

const sections = [
  { name: "Home rows", method: "homeLayout", node: <HomeLayoutSettings onError={onError}/> },
  { name: "Notifications", method: "notificationSettings", node: <NotificationSettings onNotify={() => undefined} onError={onError}/> },
  { name: "Notification channels", method: "notificationAdmin", node: <NotificationChannelSettings onNotify={() => undefined} onError={onError}/> },
  { name: "Trakt of the account", method: "trackers", node: <TraktAccountCard restricted trackProgress admin={false} onOpenServices={() => undefined} onNotify={() => undefined} onError={onError}/> },
  { name: "Trakt app", method: "trackers", node: <TraktSettings configured={false} onSave={async () => undefined} onError={onError}/> },
  { name: "TV addon", method: "tvAddonInstallation", node: <TvAddonSettings session={{ username: "alice", role: "admin" } as never} onNotify={() => undefined} onError={onError}/> },
  { name: "Libraries", method: "libraries", node: <LibraryManager onNotify={() => undefined} onError={onError}/> },
] as const;

describe("a settings section without its data", () => {
  for (const { name, method, node } of sections) {
    it(`${name}: says it is loading, then that it failed, and asks again on request`, async () => {
      let refuse!: (error: Error) => void;
      const read = vi.spyOn(api, method).mockImplementation((() => new Promise((_, reject) => { refuse = reject; })) as never);
      await act(async () => root.render(node));
      expect(host.textContent).toContain(en["common.loading"]);
      expect(host.textContent).not.toContain(en["library.emptyText"]);
      await act(async () => refuse(new Error("offline")));
      await settle();
      expect(host.textContent).toContain(en["settings.loadFailed"]);
      expect(host.textContent).not.toContain(en["library.emptyText"]);
      expect(onError).toHaveBeenCalledTimes(1);
      const asked = read.mock.calls.length;
      await act(async () => retry()!.click());
      expect(read.mock.calls.length).toBe(asked + 1);
      expect(host.textContent).toContain(en["common.loading"]);
      await act(async () => root.render(null));
      await act(async () => refuse(new Error("offline")));
      await settle();
      expect(onError).toHaveBeenCalledTimes(1);
    });
  }

  it("Addons: says why the list is empty and reads it again", async () => {
    const onChanged = vi.fn(async () => undefined);
    const list = (missing: "loading" | "failed" | undefined) =>
      <AddonManager embedded addons={[]} missing={missing} onChanged={onChanged} onNotify={() => undefined} onError={onError}/>;
    await act(async () => root.render(list("loading")));
    expect(host.textContent).toContain(en["common.loading"]);
    await act(async () => root.render(list("failed")));
    expect(host.textContent).toContain(en["settings.loadFailed"]);
    await act(async () => retry()!.click());
    expect(onChanged).toHaveBeenCalledTimes(1);
    await act(async () => root.render(list(undefined)));
    expect(retry()).toBeUndefined();
  });

  it("Trakt app: asks again once the removal is done, whatever the read before it said", async () => {
    vi.stubGlobal("confirm", () => true);
    const read = vi.spyOn(api, "trackers").mockResolvedValue({ clientIdConfigured: true } as never);
    let done!: () => void;
    const App = () => {
      const [configured, setConfigured] = useState(true);
      return <TraktSettings admin configured={configured} onError={onError}
        onSave={() => { setConfigured(false); return new Promise<void>((resolve) => { done = resolve; }); }}/>;
    };
    await act(async () => root.render(<App/>));
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === en["common.remove"])!.click());
    await settle();
    expect(host.textContent).toContain(en["traktAdmin.shipped"]);
    read.mockResolvedValue({ clientIdConfigured: false } as never);
    await act(async () => done());
    await settle();
    expect(host.textContent).toContain(en["traktAdmin.missing"]);
    vi.unstubAllGlobals();
  });

  it("Users: sign-in locks that fail once the section is gone are nobody's error", async () => {
    let refuse!: (error: Error) => void;
    vi.spyOn(api, "users").mockResolvedValue([]);
    vi.spyOn(api, "libraries").mockResolvedValue([]);
    vi.spyOn(api, "addons").mockResolvedValue([]);
    vi.spyOn(api, "roles").mockResolvedValue([]);
    vi.spyOn(api, "adminRemoteLibraries").mockResolvedValue([]);
    vi.spyOn(api, "mediaServers").mockResolvedValue({ connections: [], keyConfigured: true } as never);
    vi.spyOn(api, "signInLocks").mockImplementation(() => new Promise((_, reject) => { refuse = reject; }));
    await act(async () => root.render(<UserManager session={{ username: "boss", role: "admin" } as never} onNotify={() => undefined} onError={onError}/>));
    await act(async () => root.render(null));
    await act(async () => refuse(new Error("offline")));
    await settle();
    expect(onError).not.toHaveBeenCalled();
  });

  it("Users: a list that came without its grants still says what is missing and asks again", async () => {
    vi.spyOn(api, "users").mockResolvedValue([{ id: "u1", username: "anna", role: "user" }] as never);
    const libraries = vi.spyOn(api, "libraries").mockRejectedValue(new Error("offline"));
    vi.spyOn(api, "addons").mockResolvedValue([]);
    vi.spyOn(api, "roles").mockResolvedValue([]);
    vi.spyOn(api, "adminRemoteLibraries").mockResolvedValue([]);
    vi.spyOn(api, "mediaServers").mockResolvedValue({ connections: [], keyConfigured: true } as never);
    vi.spyOn(api, "signInLocks").mockResolvedValue({ available: false } as never);
    await act(async () => root.render(<UserManager session={{ username: "boss", role: "admin" } as never} onNotify={() => undefined} onError={onError}/>));
    await settle();
    expect(host.textContent).toContain("anna");
    expect(host.textContent).toContain(en["settings.loadFailed"]);
    libraries.mockResolvedValue([]);
    await act(async () => retry()!.click());
    await settle();
    expect(host.textContent).not.toContain(en["settings.loadFailed"]);
  });
});
