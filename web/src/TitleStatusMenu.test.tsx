import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setLocale } from "./i18n";
import type { TitleStatusAnswer } from "./types";

const api = vi.hoisted(() => ({
  get: vi.fn<() => Promise<TitleStatusAnswer>>(),
  set: vi.fn<() => Promise<TitleStatusAnswer>>(),
}));
vi.mock("./api", () => ({ api: { titleStatus: api.get, setTitleStatus: api.set } }));

const { TitleStatusMenu } = await import("./TitleStatusMenu");
const { useTitleStatus } = await import("./title-status");

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  api.get.mockReset();
  api.set.mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.querySelector(".title-status-menu")?.remove();
});

function Probe() {
  const titleStatus = useTitleStatus("movie", "tt1", true);
  return <TitleStatusMenu answer={titleStatus.answer} onTitleStatus={(status) => titleStatus.set(status, "Heat")}/>;
}

const render = async (loaded: TitleStatusAnswer) => {
  api.get.mockResolvedValue(loaded);
  await act(async () => {
    root.render(<Probe/>);
    await Promise.resolve();
  });
};

const trigger = () => host.querySelector<HTMLButtonElement>(".title-action")!;
const menu = () => document.querySelector<HTMLDivElement>(".title-status-menu");
const open = async () => { await act(async () => { trigger().click(); }); };
const choice = (label: string) =>
  [...(menu()?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? [])]
    .find((button) => button.textContent?.trim() === label);

describe("TitleStatusMenu", () => {
  it("shows a derived status and marks no explicit choice as checked", async () => {
    await render({ enabled: true, status: "watching", explicit: false });
    expect(trigger().textContent).toContain("Watching");
    expect(trigger().getAttribute("title")).toBe("Watching · From watching");
    expect(trigger().getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger().getAttribute("aria-label")).toBe("Status of this title");

    await open();
    expect(choice("No status")?.getAttribute("aria-checked")).toBe("true");
    expect(choice("Watching")?.getAttribute("aria-checked")).toBe("false");
  });

  it("puts a dropped title and calls PUT with the chosen status and title name", async () => {
    await render({ enabled: true, status: "planned", explicit: true });
    api.set.mockImplementation(async (): Promise<TitleStatusAnswer> => ({ enabled: true, status: "dropped", explicit: true }));
    await open();
    await act(async () => {
      choice("Dropped")!.click();
      await Promise.resolve();
    });

    expect(api.set).toHaveBeenCalledWith("movie", "tt1", "dropped", "Heat");
    expect(trigger().textContent).toContain("Dropped");
    // The choice closes the menu and gives focus back; opening it again explains Dropped.
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    await open();
    expect(menu()?.textContent).toContain("A dropped title leaves Continue watching until it is played again.");
  });

  it("sends null for No status", async () => {
    await render({ enabled: true, status: "dropped", explicit: true });
    api.set.mockResolvedValue({ enabled: true, status: null, explicit: false });
    await open();
    await act(async () => {
      choice("No status")!.click();
      await Promise.resolve();
    });
    expect(api.set).toHaveBeenCalledWith("movie", "tt1", null, "Heat");
    expect(trigger().textContent).toContain("Status");
  });

  it("rolls an optimistic choice back and shows an alert when PUT fails", async () => {
    await render({ enabled: true, status: "planned", explicit: true });
    api.set.mockRejectedValue(new Error("offline"));
    await open();
    await act(async () => {
      choice("Dropped")!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(trigger().textContent).toContain("Planned");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("The status could not be saved.");
  });
});
