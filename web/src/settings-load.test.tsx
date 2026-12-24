import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { HomeLayoutSettings } from "./HomeLayoutSettings";
import { LibraryManager } from "./LibraryManager";
import { NotificationChannelSettings, NotificationSettings } from "./NotificationSettings";
import { setLocale } from "./i18n";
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
    });
  }
});
