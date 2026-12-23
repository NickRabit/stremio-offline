import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HomeFilterRow, HomeLayoutResponse } from "../../server/src/home";
import { HomeFilterDialog } from "./HomeFilterDialog";
import { setLocale } from "./i18n";

const options: HomeLayoutResponse["filterOptions"] = {
  tmdb: true,
  libraries: [
    { id: "lib_films", name: "Films", type: "movie" },
    { id: "lib_shows", name: "Shows", type: "series" },
    { id: "lib_mixed", name: "Everything", type: "mixed" },
  ],
};

const filter: HomeFilterRow = {
  id: "abcdefgh1234",
  name: "Short comedies",
  type: "movie",
  libraries: ["lib_films"],
  genres: ["action", "comedy"],
  watched: "unseen",
  maxMinutes: 100,
  yearFrom: 1990,
  yearTo: 2025,
  sort: "random",
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = async (props: Partial<Parameters<typeof HomeFilterDialog>[0]> = {}) => {
  const onClose = vi.fn();
  const onSave = vi.fn();
  await act(async () => {
    root.render(<HomeFilterDialog options={options} onClose={onClose} onSave={onSave} {...props}/>);
  });
  return { onClose, onSave };
};

const button = (text: string, scope: ParentNode = host) =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.trim() === text)!;
const radio = (group: string, text: string) =>
  button(text, host.querySelector(`[role="radiogroup"][aria-label="${group}"]`)!);
const setInput = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const save = () => button("Save");

describe("HomeFilterDialog", () => {
  it("creates a filter with every field and sends the trimmed values", async () => {
    const { onSave, onClose } = await render();
    await setInput(host.querySelector<HTMLInputElement>('input[placeholder="Unwatched comedies"]')!, "  Evening  ");
    await act(async () => { radio("Show", "Films").click(); });
    await act(async () => { host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    await act(async () => {
      [...host.querySelectorAll<HTMLLabelElement>(".check-list label")]
        .find((label) => label.textContent === "Everything")!.querySelector<HTMLInputElement>("input")!.click();
    });
    await act(async () => { button("Action").click(); });
    await act(async () => { button("Comedy").click(); });
    await act(async () => { radio("Watched", "Not started").click(); });
    await setInput(host.querySelector<HTMLInputElement>('input[type="number"][max="600"]')!, "100");
    await setInput(host.querySelector<HTMLInputElement>('input[aria-label="From"]')!, "2000");
    await setInput(host.querySelector<HTMLInputElement>('input[aria-label="To"]')!, "2024");
    await act(async () => { radio("Order", "Random").click(); });
    await act(async () => { save().click(); });
    expect(onSave).toHaveBeenCalledWith({
      name: "Evening",
      type: "movie",
      libraries: ["lib_films", "lib_mixed"],
      genres: ["action", "comedy"],
      watched: "unseen",
      sort: "random",
      yearFrom: 2000,
      yearTo: 2024,
      maxMinutes: 100,
    });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps the id when editing", async () => {
    const { onSave } = await render({ filter });
    await act(async () => { save().click(); });
    expect(onSave).toHaveBeenCalledWith(filter);
  });

  it("removes an unavailable-only selection and shows all libraries", async () => {
    const unavailable = { ...filter, libraries: ["lib_removed"] };
    const { onSave } = await render({ filter: unavailable });
    const libraries = host.querySelector('[role="group"][aria-label="Libraries"]')!;
    expect(button("Remove unavailable libraries", libraries)).toBeInstanceOf(HTMLButtonElement);
    expect(host.textContent).not.toContain("lib_removed");
    await act(async () => { button("Remove unavailable libraries", libraries).click(); });
    expect(button("Remove unavailable libraries")).toBeUndefined();
    expect(host.textContent).toContain("All libraries");
    await act(async () => { save().click(); });
    expect(onSave).toHaveBeenCalledWith({ ...unavailable, libraries: [] });
  });

  it("keeps only offered libraries from a partial selection", async () => {
    const partial = { ...filter, libraries: ["lib_removed", "lib_films"] };
    const { onSave } = await render({ filter: partial });
    await act(async () => { button("Remove unavailable libraries").click(); });
    expect(button("Remove unavailable libraries")).toBeUndefined();
    expect(host.textContent).not.toContain("All libraries");
    await act(async () => { save().click(); });
    expect(onSave).toHaveBeenCalledWith({ ...partial, libraries: ["lib_films"] });
  });

  it("preserves unavailable libraries when saved without removing them", async () => {
    const unchanged = { ...filter, libraries: ["lib_removed", "lib_films"] };
    const { onSave } = await render({ filter: unchanged });
    await act(async () => { save().click(); });
    expect(onSave).toHaveBeenCalledWith(unchanged);
  });

  it("does not offer to remove unavailable libraries for an ordinary selection", async () => {
    await render({ filter });
    expect(button("Remove unavailable libraries")).toBeUndefined();
  });

  it("disables genres and length and explains the missing TMDB key", async () => {
    await render({ options: { ...options, tmdb: false } });
    expect([...host.querySelectorAll<HTMLButtonElement>(".home-filter-chips button")].every((element) => element.disabled)).toBe(true);
    expect(host.querySelector<HTMLInputElement>('input[type="number"][max="600"]')!.disabled).toBe(true);
    expect(host.textContent).toContain("Genres and length need a TMDB key in Settings.");
  });

  it("hides the length field for series", async () => {
    await render();
    await act(async () => { radio("Show", "Series").click(); });
    expect(host.querySelector('input[type="number"][max="600"]')).toBeNull();
    expect(host.querySelector('input[type="checkbox"]')).not.toBeNull();
  });

  it("keeps Save disabled while the name or numbers are invalid", async () => {
    await render();
    const reason = () => host.querySelector(".rules-blocker")?.textContent;
    expect(save().disabled).toBe(true);
    expect(reason()).toBe("Enter a name first.");
    await setInput(host.querySelector<HTMLInputElement>('input[placeholder="Unwatched comedies"]')!, "Films");
    expect(save().disabled).toBe(false);
    expect(reason()).toBeUndefined();
    await setInput(host.querySelector<HTMLInputElement>('input[type="number"][max="600"]')!, "601");
    expect(save().disabled).toBe(true);
    expect(reason()).toBe("Enter a length from 1 to 600 minutes.");
    await setInput(host.querySelector<HTMLInputElement>('input[type="number"][max="600"]')!, "100");
    await setInput(host.querySelector<HTMLInputElement>('input[aria-label="From"]')!, "2025");
    await setInput(host.querySelector<HTMLInputElement>('input[aria-label="To"]')!, "2024");
    expect(save().disabled).toBe(true);
    expect(reason()).toBe("The “from” year must not be later than the “to” year.");
    await setInput(host.querySelector<HTMLInputElement>('input[aria-label="To"]')!, "2025");
    expect(save().disabled).toBe(false);
  });
});
