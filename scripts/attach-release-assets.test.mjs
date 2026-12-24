import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./attach-release-assets.sh", import.meta.url));
const sha = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;

/** Runs the script against a stand-in `gh` that keeps the release's assets in a file. */
function attach(files, { published = "", upload = "ok" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "attach-"));
  const assets = join(root, "assets");
  writeFileSync(assets, published);
  writeFileSync(join(root, "gh"), `#!/usr/bin/env bash
if [ "$2" = view ]; then cat "$ASSETS"; exit 0; fi
if [ "$2" = delete-asset ]; then grep -v "^$4 " "$ASSETS" > "$ASSETS.new"; mv "$ASSETS.new" "$ASSETS"; exit 0; fi
echo "$4" >> "$ASSETS.uploads"
if [ "$UPLOAD" = broken ] && [ "$(wc -l < "$ASSETS.uploads")" -eq 1 ]; then echo "$(basename "$4") starter null" >> "$ASSETS"; echo "HTTP 502" >&2; exit 1; fi
if [ "$UPLOAD" = fail ]; then echo "HTTP 404" >&2; exit 1; fi
echo "$(basename "$4") uploaded sha256:$( (sha256sum "$4" 2>/dev/null || shasum -a 256 "$4") | cut -d' ' -f1)" >> "$ASSETS"
if [ "$UPLOAD" = late ]; then echo "HTTP 502" >&2; exit 1; fi
`);
  chmodSync(join(root, "gh"), 0o755);
  const paths = files.map(([path, content]) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
    return join(root, path);
  });
  const result = spawnSync("bash", [SCRIPT, ...paths], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${root}:${process.env.PATH}`, ASSETS: assets, UPLOAD: upload, GITHUB_REF_NAME: "v1.2.3", RUNNER_TEMP: root, ATTACH_RETRY_SECONDS: "0" },
  });
  let uploads = [];
  try { uploads = readFileSync(`${assets}.uploads`, "utf8").trim().split("\n"); } catch { /* nothing was uploaded */ }
  return { ...result, uploads: uploads.length };
}

test("a file staged by two jobs is attached once", () => {
  const { status, uploads } = attach([["a/ffmpeg.tar.xz", "x"], ["b/ffmpeg.tar.xz", "x"], ["b/app.zip", "y"]]);
  assert.deepEqual([status, uploads], [0, 2]);
});

test("a rerun skips the same bytes and refuses different ones", () => {
  const same = attach([["app.zip", "x"]], { published: `app.zip uploaded ${sha("x")}\n` });
  assert.deepEqual([same.status, same.uploads], [0, 0]);
  const different = attach([["app.zip", "x"]], { published: `app.zip uploaded ${sha("y")}\n` });
  assert.deepEqual([different.status, different.uploads], [1, 0]);
  assert.match(different.stderr, /already carries a different app\.zip/);
});

test("an upload GitHub broke off is removed and sent again", () => {
  const broken = attach([["app.zip", "x"]], { upload: "broken" });
  assert.deepEqual([broken.status, broken.uploads], [0, 2]);
  const leftover = attach([["app.zip", "x"]], { published: "app.zip starter null\n" });
  assert.deepEqual([leftover.status, leftover.uploads], [0, 1]);
});

test("an upload that failed but arrived counts, one that did not is tried twice", () => {
  const late = attach([["app.zip", "x"]], { upload: "late" });
  assert.deepEqual([late.status, late.uploads], [0, 1]);
  const failed = attach([["app.zip", "x"]], { upload: "fail" });
  assert.deepEqual([failed.status, failed.uploads], [1, 2]);
});
