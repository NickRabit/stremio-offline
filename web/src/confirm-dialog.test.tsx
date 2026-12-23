import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { askConfirm, ConfirmHost } from "./confirm-dialog";
import { setLocale } from "./i18n";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const button = (name: string) => [...dialog()!.querySelectorAll("button")].find((item) => item.textContent === name)!;
const asked = async (...args: Parameters<typeof askConfirm>) => {
  let answer!: Promise<boolean>;
  await act(async () => { answer = askConfirm(...args); });
  return { answer };
};

describe("askConfirm", () => {
  it("leads with the question, names the action on the button and answers", async () => {
    act(() => root.render(<ConfirmHost/>));
    const { answer } = await asked("Delete “A film”? This cannot be undone.", "Delete");
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Delete “A film”?");
    expect(dialog()!.querySelector("p")!.textContent).toBe("This cannot be undone.");
    expect(button("Delete").classList.contains("danger")).toBe(true);
    act(() => button("Delete").click());
    expect(await answer).toBe(true);
    expect(dialog()).toBeNull();
  });

  it("takes Cancel, Escape and a click outside for no", async () => {
    act(() => root.render(<ConfirmHost/>));
    for (const refuse of [
      () => button("Cancel").click(),
      () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      () => dialog()!.click(),
    ]) {
      const { answer } = await asked("Sign out?", "Sign out", false);
      expect(button("Sign out").classList.contains("danger")).toBe(false);
      act(refuse);
      expect(await answer).toBe(false);
      expect(dialog()).toBeNull();
    }
  });

  it("keeps every other key from the player and the page below", async () => {
    act(() => root.render(<ConfirmHost/>));
    const below = vi.fn();
    window.addEventListener("keydown", below);
    const { answer } = await asked("Discard?", "Discard");
    act(() => {
      for (const init of [{ key: " " }, { key: "k", ctrlKey: true }]) button("Cancel").dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true }));
    });
    window.removeEventListener("keydown", below);
    expect(below).not.toHaveBeenCalled();
    act(() => button("Cancel").click());
    expect(await answer).toBe(false);
  });

  it("keeps Escape from the dialog that asked", async () => {
    act(() => root.render(<ConfirmHost/>));
    const below = vi.fn();
    window.addEventListener("keydown", below);
    const { answer } = await asked("Discard?", "Discard");
    act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    window.removeEventListener("keydown", below);
    expect(await answer).toBe(false);
    expect(below).not.toHaveBeenCalled();
  });

  it("asks two questions one after the other", async () => {
    act(() => root.render(<ConfirmHost/>));
    const first = await asked("First?", "Yes");
    const second = await asked("Second?", "Yes");
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    act(() => button("Yes").click());
    expect(await first.answer).toBe(true);
    expect(dialog()!.querySelector("h2")!.textContent).toBe("Second?");
    act(() => button("Cancel").click());
    expect(await second.answer).toBe(false);
  });

  it("lets the browser ask where the host is not drawn", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    expect(await askConfirm("Remove?", "Remove")).toBe(true);
    expect(confirm).toHaveBeenCalledWith("Remove?");
  });
});
