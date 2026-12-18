import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TitleStatus, TitleStatusAnswer } from "./types";

const pending = vi.hoisted(() => ({
  loads: [] as Array<(answer: TitleStatusAnswer) => void>,
  saves: [] as Array<{
    status: TitleStatus | null;
    name?: string;
    resolve: (answer: TitleStatusAnswer) => void;
    reject: (error: unknown) => void;
  }>,
}));
vi.mock("./api", () => ({
  api: {
    titleStatus: () => new Promise<TitleStatusAnswer>((resolve) => { pending.loads.push(resolve); }),
    setTitleStatus: (
      _type: "movie" | "series",
      _id: string,
      status: TitleStatus | null,
      name?: string,
    ) => new Promise<TitleStatusAnswer>((resolve, reject) => {
      pending.saves.push({ status, name, resolve, reject });
    }),
  },
}));

const { useTitleStatus } = await import("./title-status");

let root: Root | undefined;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  pending.loads.length = 0;
  pending.saves.length = 0;
});

const flush = () => act(async () => {
  await Promise.resolve();
  await Promise.resolve();
});

const answer = (status: TitleStatus | null, explicit: boolean): TitleStatusAnswer =>
  ({ enabled: true, status, explicit });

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
    expect(hook!.answer).toEqual(answer("dropped", true));
    await act(async () => {
      pending.saves[0]!.resolve(answer("dropped", true));
      await saving;
    });
    await act(async () => {
      pending.loads[0]!(answer(null, false));
      await Promise.resolve();
    });
    expect(hook!.answer).toEqual(answer("dropped", true));
  });

  it("serializes two quick saves and finishes on the second answer", async () => {
    let hook: ReturnType<typeof useTitleStatus> | undefined;
    function Probe() {
      hook = useTitleStatus("movie", "tt1", true);
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root!.render(<Probe/>));
    await act(async () => {
      pending.loads[0]!(answer("planned", true));
      await Promise.resolve();
    });

    let first: Promise<boolean> | undefined;
    let second: Promise<boolean> | undefined;
    act(() => {
      first = hook!.set("watching", "Heat");
      second = hook!.set("finished", "Heat");
    });
    expect(pending.saves.map((save) => save.status)).toEqual(["watching"]);
    expect(hook!.answer).toEqual(answer("finished", true));

    await act(async () => {
      pending.saves[0]!.resolve(answer("watching", true));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pending.saves.map((save) => save.status)).toEqual(["watching", "finished"]);
    expect(hook!.answer).toEqual(answer("watching", true));

    await act(async () => {
      pending.saves[1]!.resolve(answer("finished", true));
      await Promise.all([first, second]);
    });
    expect(hook!.answer).toEqual(answer("finished", true));
  });

  it("rolls two failed saves back to the last server-confirmed answer", async () => {
    let hook: ReturnType<typeof useTitleStatus> | undefined;
    function Probe() {
      hook = useTitleStatus("movie", "tt1", true);
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root!.render(<Probe/>));
    await act(async () => {
      pending.loads[0]!(answer("planned", true));
      await Promise.resolve();
    });

    let first: Promise<boolean> | undefined;
    let second: Promise<boolean> | undefined;
    act(() => {
      first = hook!.set("watching", "Heat");
      second = hook!.set("finished", "Heat");
    });
    await act(async () => {
      pending.saves[0]!.reject(new Error("offline"));
      await first;
    });
    expect(hook!.answer).toEqual(answer("planned", true));
    expect(pending.saves.map((save) => save.status)).toEqual(["watching", "finished"]);

    await act(async () => {
      pending.saves[1]!.reject(new Error("offline"));
      await second;
    });
    expect(hook!.answer).toEqual(answer("planned", true));
  });

  it("reloads the title after a save fails before the first GET answers", async () => {
    let hook: ReturnType<typeof useTitleStatus> | undefined;
    function Probe() {
      hook = useTitleStatus("movie", "tt1", true);
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root!.render(<Probe/>));
    expect(pending.loads).toHaveLength(1);

    let saving: Promise<boolean> | undefined;
    act(() => { saving = hook!.set("dropped", "Heat"); });
    await act(async () => {
      pending.saves[0]!.reject(new Error("offline"));
      await saving;
    });
    expect(pending.loads).toHaveLength(2);
    expect(hook!.answer).toBeNull();

    await act(async () => {
      pending.loads[1]!(answer("planned", true));
      await Promise.resolve();
    });
    expect(hook!.answer).toEqual(answer("planned", true));
    await flush();
    await act(async () => {
      pending.loads[0]!(answer(null, false));
      await Promise.resolve();
    });
    expect(hook!.answer).toEqual(answer("planned", true));
  });

  it("runs a reload asked for during a save once the save settles", async () => {
    let hook: ReturnType<typeof useTitleStatus> | undefined;
    function Probe() {
      hook = useTitleStatus("movie", "tt1", true);
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root!.render(<Probe/>));
    await act(async () => {
      pending.loads[0]!(answer(null, false));
      await Promise.resolve();
    });

    let saving: Promise<boolean> | undefined;
    act(() => { saving = hook!.set("dropped", "Heat"); });
    // A favourite toggle in the detail asks for the derived status again mid-save.
    act(() => hook!.reload());
    expect(pending.loads).toHaveLength(1);

    await act(async () => {
      pending.saves[0]!.resolve(answer("dropped", true));
      await saving;
    });
    expect(pending.loads).toHaveLength(2);
    await act(async () => {
      pending.loads[1]!(answer("planned", false));
      await Promise.resolve();
    });
    expect(hook!.answer).toEqual(answer("planned", false));
  });
});
