import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "style.css"), "utf8");

/** The bodies of every `@media` block whose condition contains `condition`, and what is left without them. */
const split = (condition: string) => {
  const inside: string[] = [];
  let rest = "";
  let at = 0;
  for (;;) {
    const start = css.indexOf("@media", at);
    if (start < 0) return { inside, rest: rest + css.slice(at) };
    const open = css.indexOf("{", start);
    let end = open + 1;
    for (let depth = 1; depth; end++) depth += css[end] === "{" ? 1 : css[end] === "}" ? -1 : 0;
    if (css.slice(start, open).includes(condition)) { rest += css.slice(at, start); inside.push(css.slice(open + 1, end - 1)); }
    else rest += css.slice(at, end);
    at = end;
  }
};

it("stops every endless animation for a person who asked for less motion", () => {
  const { inside } = split("prefers-reduced-motion:reduce");
  const stopped = inside.join("\n");
  const { rest } = split("prefers-reduced-motion");
  const endless = [...rest.matchAll(/([^{}]+)\{[^{}]*animation:[^;}]*infinite[^{}]*\}/g)]
    .map((match) => match[1]!.replace(/\/\*[^]*?\*\//g, "").trim());
  expect(endless.length).toBeGreaterThan(5);
  const lastClass = (selector: string) => selector.match(/\.[\w-]+(?![^]*\.[\w-]+)/)?.[0] ?? selector;
  expect(endless.filter((selector) => !stopped.includes(lastClass(selector)))).toEqual([]);
});
