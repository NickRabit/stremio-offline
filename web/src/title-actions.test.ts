import { describe, expect, it, vi } from "vitest";
import { offered, titleActions, type StatusControl } from "./title-actions";

const status = (): StatusControl => ({ answer: { enabled: true, status: null, explicit: false }, set: vi.fn(async () => true), reload: vi.fn() });
const film = { type: "movie" as const, id: "tt1" };

describe("titleActions", () => {
  it("reads the status again once a star has landed, also after one that failed", async () => {
    const kept = status();
    let land: () => void = () => undefined;
    const toggle = vi.fn(() => new Promise<void>((done) => { land = done; }));
    const star = offered(titleActions({ child: false, name: "Heat", favorite: { on: false, toggle }, openLists: () => undefined, rated: film, status: kept }).favorite)!;
    const done = star.toggle(true);
    expect(toggle).toHaveBeenCalledWith(true);
    expect(kept.reload).not.toHaveBeenCalled();
    land();
    await done;
    expect(kept.reload).toHaveBeenCalledTimes(1);

    toggle.mockRejectedValueOnce(new Error("refused"));
    await expect(star.toggle(false)).rejects.toThrow("refused");
    expect(kept.reload).toHaveBeenCalledTimes(2);
  });

  it("keeps a chosen status under the title's name", async () => {
    const kept = status();
    await offered(titleActions({ child: false, name: "Heat", favorite: "not-offered", openLists: "not-offered", rated: film, status: kept }).status)!.set("dropped");
    expect(kept.set).toHaveBeenCalledWith("dropped", "Heat");
  });

  it("leaves lists out for a child's account and passes every other reason on", () => {
    const openLists = vi.fn<() => void>();
    const actions = titleActions({ child: true, name: "Clip", favorite: "not-offered", openLists, rated: "unknown-title", status: "unknown-title" });
    expect(actions).toEqual({ favorite: "not-offered", list: "account", rating: "unknown-title", status: "unknown-title" });
    expect(Object.values(actions).map((action) => offered(action as object | "account"))).toEqual([undefined, undefined, undefined, undefined]);
  });
});
