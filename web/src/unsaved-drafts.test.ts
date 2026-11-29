import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { hasUnsavedDrafts, resetDraftsForTests, useUnsavedDraft } from "./unsaved-drafts";

function Draft({ dirty }: { dirty: boolean }) {
  useUnsavedDraft(dirty);
  return null;
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetDraftsForTests();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetDraftsForTests();
});

describe("unsaved drafts", () => {
  it("registers only while mounted and dirty", async () => {
    await act(async () => { root.render(createElement(Draft, { dirty: false })); });
    expect(hasUnsavedDrafts()).toBe(false);

    await act(async () => { root.render(createElement(Draft, { dirty: true })); });
    expect(hasUnsavedDrafts()).toBe(true);

    await act(async () => { root.render(createElement(Draft, { dirty: false })); });
    expect(hasUnsavedDrafts()).toBe(false);

    await act(async () => { root.render(createElement(Draft, { dirty: true })); });
    expect(hasUnsavedDrafts()).toBe(true);
    await act(async () => { root.unmount(); });
    expect(hasUnsavedDrafts()).toBe(false);
  });
});
