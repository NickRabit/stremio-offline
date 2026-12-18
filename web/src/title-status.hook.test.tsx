import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TitleStatusAnswer } from "./types";

const pending = vi.hoisted(() => ({
  loads: [] as Array<(answer: TitleStatusAnswer) => void>,
  saves: [] as Array<(answer: TitleStatusAnswer) => void>,
}));
vi.mock("./api", () => ({
  api: {
    titleStatus: () => new Promise<TitleStatusAnswer>((resolve) => { pending.loads.push(resolve); }),
    setTitleStatus: () => new Promise<TitleStatusAnswer>((resolve) => { pending.saves.push(resolve); }),
  },
}));

const { useTitleStatus } = await import("./title-status");

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  pending.loads.length = 0;
  pending.saves.length = 0;
});

describe("useTitleStatus", () => {
  it("keeps a saved status when the slower first load lands after it", async () => {
    let hook: ReturnType<typeof useTitleStatus> | undefined;
    function Probe() {
      hook = useTitleStatus("movie", "tt1", true);
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root!.render(<Probe/>));
    let saving: Promise<boolean> | undefined;
    act(() => { saving = hook!.set("dropped", "Heat"); });
    expect(hook!.answer).toEqual({ status: "dropped", explicit: true });
    await act(async () => {
      pending.saves[0]!({ status: "dropped", explicit: true });
      await saving;
    });
    await act(async () => {
      pending.loads[0]!({ status: null, explicit: false });
      await Promise.resolve();
    });
    expect(hook!.answer).toEqual({ status: "dropped", explicit: true });
  });
});
