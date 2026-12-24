import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { TraktAccountCard } from "./ConnectedServices";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";
import type { TrackerConnectStatus, TrackerOverview } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const empty = () => new Response(null, { status: 204 });

const overview = (over: Partial<TrackerOverview> = {}): TrackerOverview => ({
  enabled: true,
  clientIdConfigured: true,
  keyAvailable: true,
  links: [],
  ...over,
});
const pending: Extract<TrackerConnectStatus, { status: "pending" }> = {
  status: "pending",
  userCode: "ABCD1234",
  verificationUrl: "https://trakt.tv/activate/ABCD1234",
  expiresAt: "2026-12-13T12:00:00.000Z",
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  setLocale("en");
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

const advance = async (ms: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};

const render = async (props: Partial<{
  restricted: boolean;
  trackProgress: boolean;
  admin: boolean;
  onOpenServices: () => void;
  onNotify: (text: string) => void;
  onError: (error: unknown) => void;
}> = {}) => {
  const callbacks = {
    onOpenServices: props.onOpenServices ?? vi.fn(),
    onNotify: props.onNotify ?? vi.fn(),
    onError: props.onError ?? vi.fn(),
  };
  await act(async () => {
    root.render(<TraktAccountCard restricted={props.restricted ?? false}
      trackProgress={props.trackProgress ?? true} admin={props.admin ?? false} {...callbacks}/>);
  });
  await advance(0);
  return callbacks;
};

const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === label);
const click = async (label: string) => {
  const target = button(label);
  expect(target, `"${label}" is on screen`).toBeTruthy();
  await act(async () => { target!.click(); });
  await advance(0);
};

describe("TraktAccountCard", () => {
  it("starts a connection, polls once after three seconds and reloads a linked overview", async () => {
    let trackerReads = 0;
    let statusReads = 0;
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (url === "/api/trackers/trakt/connect" && method === "POST") return Promise.resolve(json(pending, 201));
      if (url === "/api/trackers/trakt/connect" && method === "GET") {
        statusReads += 1;
        return Promise.resolve(json({ status: "linked", serviceUserName: "ada" }));
      }
      if (url === "/api/trackers") {
        trackerReads += 1;
        return Promise.resolve(json(trackerReads === 1 ? overview() : overview({
          links: [{
            provider: "trakt", serviceUserName: "ada", state: "ok",
            linkedAt: "2026-12-13T11:00:00.000Z", pending: 0, couldNotSend: 0,
          }],
        })));
      }
      throw new Error(`unexpected ${method} ${url}`);
    }));
    const onNotify = vi.fn();
    await render({ onNotify });
    statusReads = 0; // the read on mount, which finds no code in progress

    await click(en["trakt.connect"]);
    expect(host.querySelector(".trakt-code")?.textContent).toBe("ABCD1234");
    const verification = host.querySelector<HTMLAnchorElement>(`a[href="${pending.verificationUrl}"]`)!;
    expect(verification.target).toBe("_blank");
    expect(verification.rel).toBe("noreferrer");
    expect(host.querySelector<HTMLImageElement>("img.phone-sign-in-qr")?.dataset.link).toBe(pending.verificationUrl);
    expect(statusReads).toBe(0);

    await advance(2_999);
    expect(statusReads).toBe(0);
    await advance(1);
    expect(statusReads).toBe(1);
    expect(onNotify).toHaveBeenCalledWith("Trakt connected as ada.");
    expect(host.textContent).toContain("Connected as ada.");
    expect(trackerReads).toBe(2);

    await advance(6_000);
    expect(statusReads).toBe(1);
    // One read when the card opened, one poll after Connect, nothing after the link.
    expect(calls.filter((call) => call.url === "/api/trackers/trakt/connect" && call.method === "GET")).toHaveLength(2);
  });

  it.each([
    ["denied", "trakt.denied"],
    ["expired", "trakt.expired"],
  ] as const)("shows the %s result and offers Connect again", async (status, key) => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/trackers") return Promise.resolve(json(overview()));
      if (url === "/api/trackers/trakt/connect" && init?.method === "POST") return Promise.resolve(json(pending, 201));
      if (url === "/api/trackers/trakt/connect" && !init?.method) return Promise.resolve(json({ status }));
      throw new Error(`unexpected ${url}`);
    }));
    await render();
    await click(en["trakt.connect"]);
    await advance(3_000);
    expect(host.textContent).toContain(en[key]);
    expect(button(en["trakt.connect"])).toBeTruthy();
  });

  it("picks up a code that is still pending when the card opens again", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/trackers") return Promise.resolve(json(overview()));
      if (url === "/api/trackers/trakt/connect" && (init?.method ?? "GET") === "GET") return Promise.resolve(json(pending));
      throw new Error(`unexpected ${url}`);
    }));
    await render();
    expect(host.querySelector(".trakt-code")?.textContent).toBe("ABCD1234");
    expect(button(en["trakt.connect"])).toBeUndefined();
  });

  it("asks for no connect status in restricted mode", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      return Promise.resolve(json(overview()));
    }));
    await render({ restricted: true });
    expect(calls).toEqual(["GET /api/trackers"]);
  });

  it("clears the pending poll on unmount", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url === "/api/trackers") return Promise.resolve(json(overview()));
      if (url === "/api/trackers/trakt/connect" && init?.method === "POST") return Promise.resolve(json(pending, 201));
      throw new Error(`unexpected ${url}`);
    }));
    await render();
    await click(en["trakt.connect"]);
    const before = calls.length;
    act(() => root.unmount());
    await advance(6_000);
    expect(calls.slice(before)).not.toContain("GET /api/trackers/trakt/connect");
    root = createRoot(host);
  });

  it("shows queued and failed counts and disconnects only after confirmation", async () => {
    const confirmMock = vi.fn(() => false);
    vi.stubGlobal("confirm", confirmMock);
    let gone = false;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/trackers" && gone) return Promise.reject(new TypeError("offline"));
      if (url === "/api/trackers") return Promise.resolve(json(overview({
        links: [{
          provider: "trakt", serviceUserName: "ada", state: "ok",
          linkedAt: "2026-12-13T11:00:00.000Z", pending: 2, couldNotSend: 1,
        }],
      })));
      if (url === "/api/trackers/trakt" && init?.method === "DELETE") { gone = true; return Promise.resolve(empty()); }
      throw new Error(`unexpected ${url}`);
    }));
    const onNotify = vi.fn();
    await render({ onNotify });
    expect(host.textContent).toContain("2 waiting to be sent");
    expect(host.textContent).toContain("1 could not be sent");

    await click(en["trakt.disconnect"]);
    expect(confirmMock).toHaveBeenCalledWith(en["trakt.disconnectConfirm"]);
    expect((vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "DELETE"))).toHaveLength(0);

    confirmMock.mockReturnValue(true);
    await click(en["trakt.disconnect"]);
    expect(vi.mocked(fetch).mock.calls.some(([input, init]) =>
      String(input) === "/api/trackers/trakt" && init?.method === "DELETE")).toBe(true);
    expect(onNotify).toHaveBeenCalledWith(en["trakt.disconnected"]);
    // The read after it failed: the account that is no longer linked must not stay on screen.
    expect(host.textContent).not.toContain("2 waiting to be sent");
    expect(host.textContent).toContain(en["settings.loadFailed"]);
  });

  it("syncs on request, re-reads while the server is reading and says when it is done", async () => {
    const linkView = (over: object) => ({
      provider: "trakt" as const, serviceUserName: "ada", state: "ok" as const,
      linkedAt: "2026-12-13T11:00:00.000Z", pending: 0, couldNotSend: 0, ...over,
    });
    const answers = [
      overview({ links: [linkView({ lastSyncAt: "2026-12-13T10:00:00.000Z", syncing: false, skipped: 2 })] }),
      overview({ links: [linkView({ lastSyncAt: "2026-12-13T10:00:00.000Z", syncing: true })] }),
      overview({ links: [linkView({ lastSyncAt: "2026-12-13T12:00:00.000Z", syncing: false })] }),
    ];
    let reads = 0;
    let posts = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/trackers") return Promise.resolve(json(answers[Math.min(reads++, answers.length - 1)]));
      if (url === "/api/trackers/trakt/sync" && init?.method === "POST") { posts += 1; return Promise.resolve(json({ syncing: true }, 202)); }
      if (url === "/api/trackers/trakt/connect") return Promise.resolve(json({ status: "none" }));
      throw new Error(`unexpected ${url}`);
    }));
    const onNotify = vi.fn();
    await render({ onNotify });
    expect(host.textContent).toContain("Last synced");
    expect(host.textContent).toContain(en["trakt.skipped"].replace("{count}", "2"));

    await click(en["trakt.syncNow"]);
    expect(posts).toBe(1);
    expect(host.textContent).toContain(en["trakt.syncing"]);
    expect(button(en["trakt.syncNow"])?.disabled).toBe(true);
    expect(onNotify).not.toHaveBeenCalled();

    await advance(3_000);
    expect(reads).toBe(3);
    expect(host.textContent).not.toContain(en["trakt.syncing"]);
    expect(onNotify).toHaveBeenCalledWith(en["trakt.synced"]);
    await advance(10_000);
    expect(reads).toBe(3);
  });

  it("keeps re-reading after a failed read and says nothing when the sync did not complete", async () => {
    const linkView = (over: object) => ({
      provider: "trakt" as const, serviceUserName: "ada", state: "ok" as const,
      linkedAt: "2026-12-13T11:00:00.000Z", pending: 0, couldNotSend: 0, ...over,
    });
    const answers: Array<() => Response> = [
      () => json(overview({ links: [linkView({ lastSyncAt: "2026-12-13T10:00:00.000Z", syncing: false })] })),
      () => json(overview({ links: [linkView({ lastSyncAt: "2026-12-13T10:00:00.000Z", syncing: true })] })),
      () => json({ error: "Server error" }, 500),
      () => json(overview({ links: [linkView({ lastSyncAt: "2026-12-13T10:00:00.000Z", syncing: false })] })),
    ];
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/trackers") return Promise.resolve(answers[Math.min(reads++, answers.length - 1)]!());
      if (url === "/api/trackers/trakt/sync" && init?.method === "POST") return Promise.resolve(json({ syncing: true }, 202));
      if (url === "/api/trackers/trakt/connect") return Promise.resolve(json({ status: "none" }));
      throw new Error(`unexpected ${url}`);
    }));
    const onNotify = vi.fn();
    await render({ onNotify, onError: vi.fn() });
    await click(en["trakt.syncNow"]);
    await advance(3_000);
    expect(reads).toBe(3);
    await advance(3_000);
    expect(reads).toBe(4);
    expect(host.textContent).not.toContain(en["trakt.syncing"]);
    expect(onNotify).not.toHaveBeenCalled();
  });

  it("says when Trakt history was not read yet and offers a sync", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json(overview({
      links: [{
        provider: "trakt", serviceUserName: "ada", state: "ok",
        linkedAt: "2026-12-13T11:00:00.000Z", pending: 0, couldNotSend: 0,
      }],
    })))));
    await render();
    expect(host.textContent).toContain(en["trakt.notSynced"]);
    expect(button(en["trakt.syncNow"])).toBeTruthy();
  });

  it("shows a broken link and lets the account connect it again", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json(overview({
      links: [{
        provider: "trakt", serviceUserName: "ada", state: "needs-sign-in",
        linkedAt: "2026-12-13T11:00:00.000Z", pending: 1, couldNotSend: 0,
      }],
    })))));
    await render();
    expect(host.textContent).toContain(en["trakt.needsSignIn"]);
    expect(button(en["trakt.connect"])).toBeTruthy();
  });

  it("keeps all state text but renders no actions in restricted mode", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json(overview({
      links: [{
        provider: "trakt", serviceUserName: "ada", state: "needs-sign-in",
        linkedAt: "2026-12-13T11:00:00.000Z", pending: 1, couldNotSend: 0,
      }],
    })))));
    await render({ restricted: true });
    expect(host.textContent).toContain(en["trakt.linkedAs"].replace("{name}", "ada"));
    expect(host.textContent).toContain(en["trakt.needsSignIn"]);
    expect(host.querySelector("button")).toBeNull();
  });

  it("says that nothing is sent when Remember where you stopped is off", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json(overview({
      links: [{
        provider: "trakt", serviceUserName: "ada", state: "ok",
        linkedAt: "2026-12-13T11:00:00.000Z", pending: 0, couldNotSend: 0,
      }],
    })))));
    await render({ trackProgress: false });
    expect(host.textContent).toContain(en["trakt.trackingOff"]);
  });

  it("reports an unavailable database only through the card", async () => {
    const onError = vi.fn();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json({
      error: "Trackers require database storage.",
      messageKey: "err.trackersUnavailable",
    }, 409))));
    await render({ onError });
    expect(host.textContent).toContain(en["trakt.unavailable"]);
    expect(host.textContent).not.toContain(en["trakt.notLinked"]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("opens Services from a missing client id only for an administrator", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(json(overview({ clientIdConfigured: false })))));
    const first = await render({ admin: true });
    expect(host.textContent).toContain(en["trakt.noClientId"]);
    expect(button(en["trakt.connect"])).toBeUndefined();
    await click(en["trakt.openServices"]);
    expect(first.onOpenServices).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    root = createRoot(host);
    await render({ admin: false });
    expect(host.textContent).toContain(en["trakt.noClientId"]);
    expect(button(en["trakt.openServices"])).toBeUndefined();
  });
});
