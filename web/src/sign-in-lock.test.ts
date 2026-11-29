import { afterEach, expect, it, vi } from "vitest";
import { withSignInLock } from "./sign-in-lock";

afterEach(() => vi.unstubAllGlobals());

it("runs sign-in requests one at a time through the shared Web Lock", async () => {
  let tail = Promise.resolve();
  const names: string[] = [];
  vi.stubGlobal("navigator", {
    locks: {
      request: (name: string, task: () => Promise<unknown>) => {
        names.push(name);
        const run = tail.then(task);
        tail = run.then(() => undefined, () => undefined);
        return run;
      },
    },
  });
  const order: string[] = [];
  let releasePoll!: () => void;
  const poll = withSignInLock(async () => {
    order.push("poll sent");
    await new Promise<void>((resolve) => { releasePoll = resolve; });
    order.push("poll answered");
    return "approved";
  });
  const login = withSignInLock(async () => { order.push("login sent"); return "signed in"; });
  await Promise.resolve();
  expect(order).toEqual(["poll sent"]);
  releasePoll();
  expect(await poll).toBe("approved");
  expect(await login).toBe("signed in");
  expect(order).toEqual(["poll sent", "poll answered", "login sent"]);
  expect(new Set(names)).toEqual(new Set(["stremio-offline-sign-in"]));
});

it("runs the request directly where the browser has no Web Locks", async () => {
  vi.stubGlobal("navigator", {});
  expect(await withSignInLock(async () => 7)).toBe(7);
});
