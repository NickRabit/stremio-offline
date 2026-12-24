import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { renderOwnNfo } from "./library-nfo-own.js";
import { spawnServer, type SpawnedServer } from "./test-server.js";

/** Matching, deleting and the switch through the real server: only there do the store, the walk
 *  and the writer meet as they do in use. */
test("removing a match removes our file on the server too, and a test instance leaves it", async () => {
  const work = await mkdtemp(path.join(tmpdir(), "stremio-nfo-server-"));
  const root = path.join(work, "library");
  const folder = path.join(root, "x7f3 batch");
  let server: SpawnedServer | undefined;
  try {
    await mkdir(folder, { recursive: true });
    await mkdir(path.join(work, "data"));
    await writeFile(path.join(work, "data", "state.json"), JSON.stringify({ addons: [], defaultsInstalled: true }));
    await writeFile(path.join(folder, "x7f3.mkv"), "video");
    await writeFile(path.join(folder, "x7f3.nfo"), renderOwnNfo({ kind: "movie", provider: "imdb", id: "tt0113277" }));
    const boot = async (env: Record<string, string> = {}) => {
      server = await spawnServer({
        DATA_DIR: path.join(work, "data"), DOWNLOAD_DIR: path.join(work, "downloads"), LIBRARY_ROOTS: root,
        LIBRARY_AUTO_SCAN: "0", ADDON_AUTO_REFRESH: "0", ...env,
      });
    };
    let cookie = "";
    const send = async (pathname: string, body: unknown, method = "POST") => {
      const response = await fetch(`${server!.base}${pathname}`, {
        method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
      });
      assert.ok(response.ok, `${pathname} answered ${response.status}\n${server!.log()}`);
      cookie ||= response.headers.getSetCookie()[0]?.split(";")[0] ?? "";
      return response.json();
    };
    const files = async () => (await readdir(folder)).sort();
    const account = { username: "nfo-admin", password: "a-long-test-password" };

    await boot({ TEST_INSTANCE: "1" });
    await send("/api/auth/setup", account);
    const { id } = await send("/api/libraries", { name: "Films", type: "movie", root, writeNfo: true }) as { id: string };
    const match = (imdb: string) => send("/api/library/match", { path: `${id}/x7f3 batch`, type: "movie", id: imdb, scope: "unit" });
    await match("tt0113277");
    await match("");
    assert.deepEqual(await files(), ["x7f3.mkv", "x7f3.nfo"], "a copy of another instance keeps out of its files");
    await server!.stop();

    cookie = "";
    await boot();
    await send("/api/auth/login", { ...account, remember: false });
    // Matched again in this run: on Windows the first server is killed and may not have saved.
    await match("tt0113277");
    await match("");
    assert.deepEqual(await files(), ["x7f3.mkv"]);
  } finally {
    await server?.stop();
    await rm(work, { recursive: true, force: true });
  }
});
