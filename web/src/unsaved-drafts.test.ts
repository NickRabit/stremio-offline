import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { draftEdits, hasUnsavedDrafts, resetDraftsForTests, useUnsavedDraft } from "./unsaved-drafts";

function Draft({ dirty, content }: { dirty: boolean; content: string }) {
  useUnsavedDraft(dirty, content);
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
    await act(async () => { root.render(createElement(Draft, { dirty: false, content: "" })); });
    expect(hasUnsavedDrafts()).toBe(false);

    await act(async () => { root.render(createElement(Draft, { dirty: true, content: "a" })); });
    expect(hasUnsavedDrafts()).toBe(true);

    await act(async () => { root.render(createElement(Draft, { dirty: false, content: "ab" })); });
    expect(hasUnsavedDrafts()).toBe(false);

    await act(async () => { root.render(createElement(Draft, { dirty: true, content: "abc" })); });
    expect(hasUnsavedDrafts()).toBe(true);
    await act(async () => { root.unmount(); });
    expect(hasUnsavedDrafts()).toBe(false);
  });

  it("counts content changes only after the first render and only while dirty", async () => {
    await act(async () => { root.render(createElement(Draft, { dirty: true, content: "a" })); });
    expect(draftEdits()).toBe(0);

    await act(async () => { root.render(createElement(Draft, { dirty: true, content: "ab" })); });
    expect(draftEdits()).toBe(1);

    await act(async () => { root.render(createElement(Draft, { dirty: false, content: "abc" })); });
    expect(draftEdits()).toBe(1);

    await act(async () => { root.render(createElement(Draft, { dirty: true, content: "abcd" })); });
    expect(draftEdits()).toBe(2);

    await act(async () => { root.unmount(); });
    resetDraftsForTests();
    expect(draftEdits()).toBe(0);
  });
});
