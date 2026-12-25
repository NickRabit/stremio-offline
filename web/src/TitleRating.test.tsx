import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setLocale } from "./i18n";

const api = vi.hoisted(() => ({ titleRating: vi.fn(), setTitleRating: vi.fn(), remoteState: vi.fn(), saveRemoteState: vi.fn() }));
vi.mock("./api", () => ({ api }));
const { TitleRating } = await import("./TitleRating");

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  for (const mock of Object.values(api)) mock.mockReset().mockResolvedValue({});
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const show = (title: Parameters<typeof TitleRating>[0]["title"]) => act(async () => { root.render(<TitleRating title={title}/>); });
const button = () => host.querySelector<HTMLButtonElement>(".title-action");
const pick = async (label: string) => {
  await act(async () => { button()!.click(); });
  const choice = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')].find((node) => (node.getAttribute("aria-label") ?? node.textContent) === label)!;
  await act(async () => { choice.click(); });
};

describe("TitleRating", () => {
  it("shows, changes and clears the account's rating of a title", async () => {
    api.titleRating.mockResolvedValue({ enabled: true, rating: null });
    await show({ type: "movie", id: "tt1" });
    expect(button()!.querySelector(".title-action-label")!.textContent).toBe("Rate");
    await pick("8/10");
    expect(api.setTitleRating).toHaveBeenLastCalledWith("movie", "tt1", 8);
    expect(button()!.querySelector(".title-action-label")!.textContent).toBe("8/10");
    expect(button()!.getAttribute("aria-label")).toBe("My rating · 8/10");
    await pick("8/10");
    expect(api.setTitleRating).toHaveBeenCalledTimes(1);
    await pick("No rating");
    expect(api.setTitleRating).toHaveBeenLastCalledWith("movie", "tt1", null);
    expect(button()!.querySelector(".title-action-label")!.textContent).toBe("Rate");
  });

  it("offers taking a rating back only where there is one", async () => {
    api.titleRating.mockResolvedValue({ enabled: true, rating: null });
    await show({ type: "movie", id: "tt1" });
    await act(async () => { button()!.click(); });
    expect([...document.querySelectorAll('[role="menuitemradio"]')].map((node) => node.textContent)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]);
  });

  it("moves over the numbers with the arrows from the rating given, and Escape returns to the button", async () => {
    api.titleRating.mockResolvedValue({ enabled: true, rating: 7 });
    await show({ type: "movie", id: "tt1" });
    await act(async () => { button()!.click(); });
    const press = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
    const seen = [document.activeElement!.textContent];
    for (const key of ["ArrowRight", "ArrowUp", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowLeft"]) { await press(key); seen.push(document.activeElement!.textContent); }
    expect(seen).toEqual(["7", "8", "3", "8", "No rating", "1", "No rating"]);
    await press("Escape");
    expect(document.activeElement).toBe(button());
  });

  it("goes back and says so when the rating was not saved", async () => {
    api.remoteState.mockResolvedValue({ rating: 4 });
    api.saveRemoteState.mockRejectedValue(new Error("down"));
    await show({ libraryId: "l", itemId: "m1" });
    await pick("9/10");
    expect(api.saveRemoteState).toHaveBeenCalledWith("l", "m1", { rating: 9 });
    expect(button()!.querySelector(".title-action-label")!.textContent).toBe("4/10");
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("The rating could not be saved.");
  });

  it("falls back to the last rating the server took when several changes fail", async () => {
    api.titleRating.mockResolvedValue({ enabled: true, rating: 2 });
    const answers: Array<(ok: boolean) => void> = [];
    api.setTitleRating.mockImplementation(() => new Promise<void>((resolve, reject) => { answers.push((ok) => ok ? resolve() : reject(new Error("down"))); }));
    await show({ type: "movie", id: "tt1" });
    await pick("7/10");
    await pick("9/10");
    await act(async () => { answers[0]!(false); });
    await act(async () => { answers[1]!(false); });
    expect(button()!.querySelector(".title-action-label")!.textContent).toBe("2/10");
  });

  it("holds its place until the rating is known", async () => {
    await show({ libraryId: "l", itemId: "m1", rating: "loading" });
    expect(button()!.disabled).toBe(true);
    await show({ libraryId: "l", itemId: "m1", rating: 6 });
    expect(button()!.disabled).toBe(false);
    expect(button()!.querySelector(".title-action-label")!.textContent).toBe("6/10");
    expect(api.remoteState).not.toHaveBeenCalled();
  });
});
