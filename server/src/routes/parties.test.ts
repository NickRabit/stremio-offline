import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import express from "express";
import { AppError } from "../errors.js";
import { PartyRegistry, type PartyView } from "../live/party.js";
import type { PartyTitleDeps } from "../live/party-title.js";
import { registerPartyRoutes, type PartyRouteDeps } from "./parties.js";

interface Account { id: string; username: string; role: "user"; permissionsVersion: number; child?: boolean; catalogue?: boolean; files: string[] }

const setup = async (t: TestContext) => {
  const accounts: Account[] = ["ann", "kid"].map((name) => ({
    id: name, username: name, role: "user", permissionsVersion: 1, ...(name === "kid" ? { child: true } : {}), files: ["one.mkv", ...(name === "ann" ? ["two.mkv"] : [])],
  }));
  const seen = new Map<string, PartyView>();
  const parties = new PartyRegistry({ tell: (member, event, data) => { if (event === "party") seen.set(member, structuredClone(data as PartyView)); } });
  let asked: () => void | Promise<void> = () => undefined;
  const titles = {
    file: async (value, viewer) => {
      await asked();
      if (!accounts.find((entry) => entry.id === viewer.id)!.files.includes(value)) throw new Error("hidden");
      return value;
    },
    fileName: () => undefined,
    nextFile: async (value) => value === "one.mkv" ? "two.mkv" : undefined,
  } as Partial<PartyTitleDeps> as PartyTitleDeps;
  const app = express();
  app.use(express.json());
  const who = (req: express.Request) => accounts.find((entry) => entry.id === req.get("x-test-user"));
  registerPartyRoutes(app, {
    store: { users: () => accounts, prefs: () => ({ uiLanguage: "en" }) },
    devices: { labelOf: () => "", nameOf: () => "" },
    parties, titles,
    currentUser: who, currentSession: (req: express.Request) => ({ sid: `sid-${who(req)?.id}` }), requireAccess: () => undefined,
  } as unknown as PartyRouteDeps);
  app.use(((error, _req, res, _next) => { res.status(error instanceof AppError ? error.status ?? 500 : 500).json({ error: String(error) }); }) as express.ErrorRequestHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => { server.close(); parties.close(); });
  await once(server, "listening");
  const send = async (user: string, path: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/parties${path}`, {
      method: "POST", headers: { "content-type": "application/json", "x-test-user": user }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, string> };
  };
  const follow = (user: string, id: string) => {
    const member = parties.member(id, { key: `sid-${user}`, userId: user })!.id;
    parties.connected(id, member, `sid-${user}`);
    return () => seen.get(member)!;
  };
  return { accounts, parties, send, follow, whileAsked: (run: typeof asked) => { asked = run; } };
};
const start = { title: { kind: "file", path: "one.mkv" }, position: 0 };
const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

test("an account that becomes a child while its party is being made does not lead one", async (t) => {
  const { accounts, parties, send, whileAsked } = await setup(t);
  const ann = accounts[0]!;
  whileAsked(() => { if (!ann.child) { ann.child = true; ann.permissionsVersion += 1; } });
  assert.equal((await send("ann", "", start)).status, 403);
  assert.equal(parties.size().parties, 0);
});

test("what follows is named only to those who may open it", async (t) => {
  const { accounts, send, follow } = await setup(t);
  const made = (await send("ann", "", start)).body;
  const ann = follow("ann", made.id!);
  await settled();
  assert.equal(ann().next, "two");
  const { nonce } = (await send("kid", "/inspect", { code: made.code })).body;
  assert.equal((await send("kid", "/join", { nonce })).status, 200);
  const kid = follow("kid", made.id!);
  await settled();
  assert.equal(ann().next, "two");
  assert.equal(kid().next, undefined);
  accounts[1]!.files.push("two.mkv");
  const again = (await send("kid", "/inspect", { id: made.id })).body;
  await send("kid", "/join", { nonce: again.nonce });
  await settled();
  assert.equal(kid().next, "two");
});
