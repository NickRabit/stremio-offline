import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NameDialog } from "./NameDialog";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const input = () => host.querySelector("input")!;
const type = (value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
});
const submit = () => act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
const open = (props: Partial<Parameters<typeof NameDialog>[0]> = {}) => {
  const onSubmit = vi.fn(async () => {});
  const onClose = vi.fn();
  act(() => root.render(<NameDialog title="Rename" label="New name" submitLabel="Save" initial="Alien.mkv" onSubmit={onSubmit} onClose={onClose} {...props}/>));
  return { onSubmit, onClose };
};

describe("NameDialog", () => {
  it("offers the old name with only its stem selected", () => {
    open();
    expect(input().value.slice(input().selectionStart!, input().selectionEnd!)).toBe("Alien");
  });

  it("saves a changed name without its outer spaces and closes", async () => {
    const { onSubmit, onClose } = open();
    type("  Aliens.mkv ");
    await submit();
    expect(onSubmit).toHaveBeenCalledWith("Aliens.mkv");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does nothing for an empty or an unchanged name", async () => {
    const { onSubmit } = open();
    await submit();
    type("   ");
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("stays open with the reason and the typed name when the server refuses", async () => {
    const { onClose } = open({ onSubmit: async () => { throw new Error("already there"); } });
    type("Aliens.mkv");
    await submit();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("already there");
    expect(input().value).toBe("Aliens.mkv");
    expect(onClose).not.toHaveBeenCalled();
  });
});
