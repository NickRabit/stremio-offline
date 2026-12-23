import assert from "node:assert/strict";
import test from "node:test";
import { MissingPictures } from "./missing-pictures.js";

test("a picture its host does not have is left alone for a while, a passing failure is not", () => {
  let now = 0;
  const missing = new MissingPictures(1000, () => now);
  missing.note("https://pictures.example/gone.jpg", 404);
  missing.note("https://pictures.example/busy.jpg", 503);
  assert.equal(missing.has("https://pictures.example/gone.jpg"), true);
  assert.equal(missing.has("https://pictures.example/busy.jpg"), false);
  now = 1000;
  assert.equal(missing.has("https://pictures.example/gone.jpg"), false);
});
