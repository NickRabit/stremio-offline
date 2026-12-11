import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WatchedTitleAnswer } from "./types";

const pending: Array<(answer: WatchedTitleAnswer) => void> = [];
vi.mock("./api", () => ({
  api: {
    watchedTitle: () => new Promise<WatchedTitleAnswer>((resolve) => { pending.push(resolve); }),
    markWatched: () => new Promise<WatchedTitleAnswer>((resolve) => { pending.push(resolve); }),
  },
}));

const { useWatchedTitle } = await import("./watch-history");

const film = (watched: boolean): WatchedTitleAnswer => ({ enabled: true, type: "movie", id: "tt1", watched } as WatchedTitleAnswer);

let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); pending.length = 0; });

describe("useWatchedTitle", () => {
  it("keeps a mark's answer when the slower first load lands after it", async () => {
    let hook: ReturnType<typeof useWatchedTitle> | undefined;
    function Probe() {
      hook = useWatchedTitle("movie", "tt1", true);
      return null;
    }
    root = createRoot(document.createElement("div"));
    act(() => root!.render(<Probe />));
    expect(pending).toHaveLength(1);
    let marking: Promise<boolean> | undefined;
    act(() => { marking = hook!.mark({ scope: "title", watched: true }); });
    await act(async () => { pending[1]!(film(true)); await marking; });
    expect(hook!.answer).toEqual(film(true));
    // The load sent before the mark answers last, with the state from before the mark.
    await act(async () => { pending[0]!(film(false)); await Promise.resolve(); });
    expect(hook!.answer).toEqual(film(true));
  });
});
