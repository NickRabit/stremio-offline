import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  networkAway,
  noteNetwork,
  refreshNetwork,
  resetNetworkForTests,
  useNetworkAway,
} from "./network-place";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  resetNetworkForTests();
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  resetNetworkForTests();
  vi.unstubAllGlobals();
});

describe("network place", () => {
  it("accepts only away, home and boolean values", () => {
    expect(networkAway()).toBe(false);
    noteNetwork("away");
    expect(networkAway()).toBe(true);
    noteNetwork("garbage");
    expect(networkAway()).toBe(true);
    noteNetwork("home");
    expect(networkAway()).toBe(false);
    noteNetwork(true);
    expect(networkAway()).toBe(true);
    noteNetwork(42 as never);
    noteNetwork(null);
    expect(networkAway()).toBe(true);
    noteNetwork(false);
    expect(networkAway()).toBe(false);
  });

  it("keeps the last value when refresh fails and takes the answer on success", async () => {
    noteNetwork(true);
    const fetchMock = vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", fetchMock);
    await expect(refreshNetwork()).resolves.toBeUndefined();
    expect(networkAway()).toBe(true);

    fetchMock.mockResolvedValue(json({ away: false }));
    await refreshNetwork();
    expect(fetchMock).toHaveBeenLastCalledWith("/api/network", expect.any(Object));
    expect(networkAway()).toBe(false);
  });

  it("notifies subscribers only when the value changes and reset keeps them attached", () => {
    let renders = 0;
    const Probe = () => {
      renders += 1;
      useNetworkAway();
      return null;
    };
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(createElement(Probe)));
    expect(renders).toBe(1);

    act(() => noteNetwork("home"));
    expect(renders).toBe(1);
    act(() => noteNetwork("away"));
    expect(renders).toBe(2);
    act(() => noteNetwork("garbage"));
    act(() => noteNetwork("away"));
    expect(renders).toBe(2);

    act(() => resetNetworkForTests());
    expect(renders).toBe(3);
    act(() => noteNetwork("away"));
    expect(renders).toBe(4);
  });
});
