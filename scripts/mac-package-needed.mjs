// Says whether a pull request has to wait for a macOS runner: `true` when the desktop app or a
// dependency changes between two commits, `false` for a version bump and for documentation.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const ALWAYS = new Set([".github/workflows/desktop-package-mac.yml", "scripts/mac-package-needed.mjs"]);

function withoutOwnVersions(path, text) {
  const json = JSON.parse(text);
  delete json.version;
  if (path === "package-lock.json") {
    for (const [name, entry] of Object.entries(json.packages ?? {})) {
      if (!name.includes("node_modules/")) delete entry.version;
    }
  }
  return JSON.stringify(json);
}

/** @param read returns a file's text before and after, or null where it does not exist. */
export function macPackageNeeded(files, read) {
  return files.some((path) => {
    if (ALWAYS.has(path)) return true;
    if (path === "desktop/package.json" || path === "package-lock.json") {
      const [before, after] = read(path);
      if (before === null || after === null) return true;
      return withoutOwnVersions(path, before) !== withoutOwnVersions(path, after);
    }
    return path.startsWith("desktop/") && !path.endsWith(".md");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head] = process.argv.slice(2);
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const files = git("diff", "--name-only", "--no-renames", "-z", base, head).split("\0").filter(Boolean);
  const show = (ref, path) => (git("ls-tree", "--name-only", ref, "--", path) ? git("show", `${ref}:${path}`) : null);
  console.log(macPackageNeeded(files, (path) => [show(base, path), show(head, path)]));
}
