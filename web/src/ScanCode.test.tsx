import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { setLocale } from "./i18n";
import { ScanCode } from "./ScanCode";

it("shows what to do, the picture, the code and Copy in one order everywhere", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  const writeText = vi.fn(async () => undefined);
  vi.stubGlobal("isSecureContext", true);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<ScanCode lead={<p>Scan it</p>} link="https://films.example" alt="Picture" code="ABCD 2345" copyLabel="Copy"><p>Valid</p></ScanCode>));
  expect([...host.querySelector(".scan-block")!.children].map((child) => child.className || child.textContent))
    .toEqual(["Scan it", "scan-qr", "scan-code", "link-button scan-copy", "Valid"]);
  await act(async () => { host.querySelector<HTMLButtonElement>(".scan-copy")!.click(); });
  expect(writeText).toHaveBeenCalledWith("ABCD2345");
  expect(host.querySelector(".scan-copy")!.textContent).toContain("Copied");
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
