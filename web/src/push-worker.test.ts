// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const source = readFileSync(fileURLToPath(new URL("../public/sw.js", import.meta.url)), "utf8");

/** What the worker shows for one push when the server answers like this. */
const shownFor = async (answer: () => Promise<unknown>): Promise<string[]> => {
  const shown: string[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  runInNewContext(source, {
    self: {
      addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
      registration: {
        pushManager: { getSubscription: async () => null },
        showNotification: async (_title: string, { body }: { body: string }) => { shown.push(body); },
      },
    },
    fetch: answer,
  });
  let done: Promise<unknown> = Promise.resolve();
  listeners.get("push")!({ waitUntil: (work: Promise<unknown>) => { done = work; } });
  await done;
  return shown;
};
const answered = (status: number) => async () => ({
  ok: status < 400, status, type: "basic", headers: new Map([["content-type", "application/json"]]), json: async () => ({}),
});

it("asks for a sign-in only when the server says nobody is signed in", async () => {
  expect(await shownFor(answered(401))).toEqual(["Something new in Stremio Offline. Sign in to see it."]);
  expect(await shownFor(answered(403))).toEqual(["Something new in Stremio Offline"]);
  expect(await shownFor(answered(502))).toEqual(["Something new in Stremio Offline"]);
  expect(await shownFor(async () => { throw new Error("offline"); })).toEqual(["Something new in Stremio Offline"]);
});
