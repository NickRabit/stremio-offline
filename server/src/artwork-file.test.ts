import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { resolveArtworkFile } from "./artwork-file.js";

test("an artwork file must resolve to a regular file inside a library or the artwork directory", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "stremio-artwork-file-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const library = path.join(base, "library");
  const artwork = path.join(base, "artwork");
  const outside = path.join(base, "outside.jpg");
  await mkdir(library);
  await mkdir(artwork);
  await writeFile(outside, "outside");
  await writeFile(path.join(library, "own.jpg"), "library");
  await writeFile(path.join(artwork, "generated.jpg"), "artwork");
  await symlink(outside, path.join(library, "escape.jpg"));
  await symlink(path.join(library, "own.jpg"), path.join(library, "alias.jpg"));

  assert.equal((await resolveArtworkFile(path.join(library, "escape.jpg"), [{ root: library }], artwork)), undefined);
  assert.equal((await resolveArtworkFile(path.join(library, "alias.jpg"), [{ root: library }], artwork))?.path,
    await realpath(path.join(library, "own.jpg")));
  assert.equal((await resolveArtworkFile(path.join(artwork, "generated.jpg"), [{ root: library }], artwork))?.path,
    await realpath(path.join(artwork, "generated.jpg")));
  assert.equal(await resolveArtworkFile(library, [{ root: library }], artwork), undefined);
});
