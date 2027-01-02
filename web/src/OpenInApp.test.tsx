// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenInApp } from "./OpenInApp";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Mobile/15E148 Safari/604.1";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Safari/605.1.15";

describe("OpenInApp", () => {
  let host: HTMLElement;
  let root: Root;
  const show = async (agent: string, touches: number, link: { pair: string } | { party: string } = { party: "AB12" }) => {
    vi.stubGlobal("navigator", { ...navigator, userAgent: agent, maxTouchPoints: touches, languages: ["en"], language: "en" });
    await act(async () => { root.render(<OpenInApp link={link}/>); });
    return host.querySelector("a")?.getAttribute("href") ?? null;
  };
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement("div");
    root = createRoot(host);
  });
  afterEach(async () => { await act(async () => { root.unmount(); }); vi.unstubAllGlobals(); });

  it("offers the app on an iPhone and an iPad, with the code and no address", async () => {
    expect(await show(IPHONE, 5)).toBe("stremio-offline://open?party=AB12");
    expect(await show(MAC, 5, { pair: "K7 2&x" })).toBe("stremio-offline://open?pair=K7+2%26x");
  });

  it("offers nothing where there is no such app, nor inside it", async () => {
    expect(await show(MAC, 0)).toBeNull();
    expect(await show("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/141.0 Mobile Safari/537.36", 5)).toBeNull();
    expect(await show(`${IPHONE} StremioOfflinePhone/0.9.93`, 5)).toBeNull();
  });
});
