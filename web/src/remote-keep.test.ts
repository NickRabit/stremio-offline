import { afterEach, expect, it, vi } from "vitest";
import { api } from "./api";
import { remoteKeepRequests, showEpisodes } from "./remote-keep";
import type { RemoteItem } from "./types";

const episode = (number: number, over: Partial<RemoteItem> = {}): RemoteItem =>
  ({ id: `e${number}`, name: `Part ${number}`, type: "episode", season: 1, episode: number, seriesId: "s", providerIds: {}, ...over });
const show: RemoteItem = { id: "s", name: "Show", type: "series", providerIds: {} };
type Page = Awaited<ReturnType<typeof api.remoteBrowse>>;
const pages = (answer: (cursor: number) => { items: RemoteItem[]; cursor?: string }) =>
  vi.spyOn(api, "remoteBrowse").mockImplementation(async (_, asked) => answer(Number(asked?.cursor ?? 0)) as Page);

afterEach(() => vi.restoreAllMocks());

it("reads a long show to its end, a page that only repeats included", async () => {
  pages((at) => ({ items: at === 3 ? [episode(1)] : [episode(at)], ...(at < 60 ? { cursor: String(at + 1) } : {}) }));
  const read = await showEpisodes("lib", "s");
  expect(read).toHaveLength(60);
  expect(read.at(-1)!.id).toBe("e60");
});

it("says that a show which never ends was not read whole", async () => {
  pages((at) => ({ items: [episode(at)], cursor: String((at + 1) % 3) }));
  await expect(showEpisodes("lib", "s")).rejects.toThrow("could not be read completely");
});

it("leaves episodes without a number out of a whole show, and keeps a picked one as a video of its own", async () => {
  const loose = episode(9, { name: "Bonus", season: undefined, episode: undefined });
  pages(() => ({ items: [episode(1), loose, episode(2, { season: 0 })] }));
  const whole = await remoteKeepRequests("lib", [show], null);
  expect(whole.unnumbered).toBe(1);
  expect(whole.requests.map((request) => "season" in request ? [request.season, request.episode] : null)).toEqual([[1, 1], [0, 2]]);
  const picked = await remoteKeepRequests("lib", [loose], show);
  expect(picked).toEqual({ unnumbered: 0, requests: [
    { kind: "catalogue", type: "movie", title: "Show – Bonus", remote: { libraryId: "lib", itemId: "e9" } },
  ] });
});
