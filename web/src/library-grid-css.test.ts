import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

// The phone app puts a library card of its own among the posters of the only library.
it("gives library cards their wide columns only where nothing but cards stands", () => {
  const wide = [...css.matchAll(/([^{}]*\.browse-grid:has\(\.browse-item\.library\)[^{}]*)\{grid-template-columns/g)].map(([, selector]) => selector!.trim());
  expect(wide).toHaveLength(2);
  for (const selector of wide) expect(selector).toContain(":not(:has(>.browse-item:not(.library)))");
});
