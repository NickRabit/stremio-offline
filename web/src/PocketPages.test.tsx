import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { PocketCopyNotice } from "./PocketPages";

it("says when the copy was made, and stays up when the time on the disk is damaged", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => { root.render(<PocketCopyNotice syncedAt="2026-12-29T17:40:00.000Z"/>); });
  expect(host.textContent).toContain("29");
  await act(async () => { root.render(<PocketCopyNotice syncedAt="now"/>); });
  expect(host.querySelector("p")).toBeNull();
  await act(async () => { root.unmount(); });
});
