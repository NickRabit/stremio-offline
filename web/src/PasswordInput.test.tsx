import { afterEach, describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ReactNode } from "react";
import { PasswordInput } from "./PasswordInput";

let root: Root;
let host: HTMLDivElement;

const render = (node: ReactNode) => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(node));
};
const toggle = () => host.querySelector<HTMLButtonElement>(".password-toggle")!;

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("PasswordInput", () => {
  it("reveals and hides the typed password without losing it", () => {
    render(<PasswordInput aria-label="Password" defaultValue="hunter22"/>);
    const input = host.querySelector("input")!;
    expect(input.type).toBe("password");
    expect(toggle().getAttribute("aria-label")).toBe("Show password");
    act(() => toggle().click());
    expect(input.type).toBe("text");
    expect(input.value).toBe("hunter22");
    expect(toggle().getAttribute("aria-label")).toBe("Hide password");
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    act(() => toggle().click());
    expect(input.type).toBe("password");
  });

  it("does not submit the surrounding form", () => {
    let submitted = false;
    render(<form onSubmit={(event) => { event.preventDefault(); submitted = true; }}><PasswordInput aria-label="Secret"/></form>);
    act(() => toggle().click());
    expect(submitted).toBe(false);
  });
});
