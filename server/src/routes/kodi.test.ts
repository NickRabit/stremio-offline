import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import express from "express";
import { registerKodiRoutes, storedZip } from "./kodi.js";

const start = async (t: TestContext, built: boolean) => {
  const folder = await mkdtemp(path.join(tmpdir(), "kodi-"));
  if (built) {
    await mkdir(path.join(folder, "script.stremio.offline/resources/media"), { recursive: true });
    await writeFile(path.join(folder, "script.stremio.offline/addon.xml"), '<?xml version="1.0"?>\n<addon id="script.stremio.offline" version="1.2.3"/>\n');
    await writeFile(path.join(folder, "script.stremio.offline/resources/media/icon.png"), "icon");
    await writeFile(path.join(folder, "script.stremio.offline-1.2.3.zip"), "program");
  }
  const app = express();
  registerKodiRoutes(app, folder, (_req, _res, next) => next());
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(async () => { server.close(); await rm(folder, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, folder, get: (address: string) => fetch(base + address) };
};

test("Kodi finds the add-on, its version and its checksum", async (t) => {
  const { get } = await start(t, true);
  const index = await (await get("/kodi/addons.xml")).text();
  assert.equal(index.match(/<\?xml/g)?.length, 1);
  assert.match(index, /<addons>\n<addon id="script\.stremio\.offline" version="1\.2\.3"\/>\n<\/addons>/);
  assert.equal(await (await get("/kodi/addons.xml.md5")).text(), createHash("md5").update(index).digest("hex"));
  const zip = "/kodi/script.stremio.offline/script.stremio.offline-1.2.3.zip";
  assert.equal(await (await get(zip)).text(), "program");
  assert.ok((await (await get(`${zip}.sha256`)).text()).startsWith(createHash("sha256").update("program").digest("hex")));
  assert.equal((await get("/kodi/script.stremio.offline/script.stremio.offline-1.2.2.zip")).status, 404);
  assert.equal((await get("/kodi/script.stremio.offline/..%2f..%2fsecret")).status, 404);
});

test("the repository points at the address it was fetched from", async (t) => {
  const { base, folder, get } = await start(t, true);
  const [, name, shown] = /<a href="([^"]*)">(.*?)<\/a>\s/.exec(await (await get("/kodi/")).text()) ?? [];
  assert.equal(name, "repository.stremio.offline-1.0.0.zip");
  assert.equal(shown, name, "Kodi leaves out a link whose address differs from its name");
  assert.equal((await get("/kodi")).url, `${base}/kodi/`, "without the slash the link would lead elsewhere");
  const file = path.join(folder, name);
  await writeFile(file, Buffer.from(await (await get(`/kodi/${name}`)).arrayBuffer()));
  if (process.platform !== "win32") execFileSync("unzip", ["-tq", file]);
  const manifest = await readFile(file, "latin1");
  assert.ok(manifest.includes(`<info compressed="false">${base}/kodi/addons.xml</info>`));
  assert.ok(manifest.includes(`<datadir zip="true">${base}/kodi/</datadir>`));
});

test("behind a proxy that changes the host the repository points at PUBLIC_URL", async (t) => {
  const { base } = await start(t, true);
  const before = process.env.PUBLIC_URL;
  process.env.PUBLIC_URL = "https://media.example.net/offline/";
  t.after(() => { if (before === undefined) delete process.env.PUBLIC_URL; else process.env.PUBLIC_URL = before; });
  const name = "/kodi/repository.stremio.offline-1.0.0.zip";
  const read = async (headers: Record<string, string>) => Buffer.from(await (await fetch(base + name, { headers })).arrayBuffer()).toString("latin1");
  assert.ok((await read({ "x-forwarded-proto": "https" })).includes("https://media.example.net/offline/kodi/addons.xml<"));
  assert.ok((await read({})).includes(`${base}/kodi/addons.xml<`));
  // Relative, so that a path the proxy adds in front stays.
  assert.equal((await fetch(`${base}/kodi`, { redirect: "manual" })).headers.get("location"), "kodi/");
});

test("a server built without the add-on answers that there is none", async (t) => {
  const { folder, get } = await start(t, false);
  for (const address of ["/kodi/", "/kodi/addons.xml", "/kodi/script.stremio.offline/script.stremio.offline-undefined.zip"]) {
    assert.equal((await get(address)).status, 404);
  }
  await mkdir(path.join(folder, "script.stremio.offline/resources/media"), { recursive: true });
  await writeFile(path.join(folder, "script.stremio.offline/addon.xml"), '<addon id="script.stremio.offline" version="1.2.3"/>');
  await writeFile(path.join(folder, "script.stremio.offline/resources/media/icon.png"), "icon");
  await writeFile(path.join(folder, "script.stremio.offline-1.2.3.zip"), "program");
  assert.equal((await get("/kodi/addons.xml")).status, 200);
});

test("an empty zip is still a zip", () => assert.equal(storedZip([]).length, 22));
