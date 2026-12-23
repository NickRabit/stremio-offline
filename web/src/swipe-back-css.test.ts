import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "style.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.trim(), body: body! }));

// Chrome and Safari take a trackpad's sideways swipe as Back only when no scroller under the
// pointer keeps the sideways overscroll to itself, and the shorthand keeps both directions.
describe("a sideways swipe over a panel", () => {
  it("is kept only by what scrolls sideways", () => {
    const keeps = rules.filter(({ body }) => /overscroll-behavior(-x|-inline)?:\s*(contain|none)/.test(body));
    expect(keeps.length).toBeGreaterThan(0);
    expect(keeps.filter(({ body }) => !/overflow-x:\s*(auto|scroll)|scroll-snap-type:\s*x/.test(body)).map(({ selector }) => selector)).toEqual([]);
    expect(keeps.filter(({ body }) => /overscroll-behavior:/.test(body)).map(({ selector }) => selector)).toEqual([]);
  });

  it("passes through a strip of a title on a computer", () => {
    expect(css).toMatch(/@media\s*\(hover:hover\) and \(pointer:fine\)\{\.extras-strip\{overscroll-behavior-x:auto\}\}/);
  });
});
