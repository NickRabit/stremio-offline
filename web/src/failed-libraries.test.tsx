// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { FailedLibraries } from "./FailedLibraries";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("names every library that is away on one line and asks all of them again", async () => {
  const host = document.createElement("div"), retry = vi.fn();
  const failed = ["A", "B", "C"].map((name) => ({ libraryId: name, provider: "jellyfin", name }));
  await act(async () => createRoot(host).render(<FailedLibraries failed={failed} retry={retry}/>));
  expect(host.querySelectorAll(".notice")).toHaveLength(1);
  expect(host.querySelector("b")?.textContent).toBe("Jellyfin · A, Jellyfin · B, Jellyfin · C");
  await act(async () => host.querySelector("button")!.click());
  expect(retry.mock.calls.map(([id]) => id)).toEqual(["A", "B", "C"]);
});
