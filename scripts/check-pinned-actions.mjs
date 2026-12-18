// Every action a workflow runs is pinned to a commit, so a moved or hijacked tag cannot change
// what runs with the repository's secrets. Dependabot keeps the pins and their version comments
// current.
import { readdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The `uses:` references in one workflow that are not a local path or a full commit SHA. */
export function mutableReferences(source) {
  const found = [];
  for (const [index, line] of source.split("\n").entries()) {
    const match = line.match(/^\s*-?\s*uses:\s*["']?([^\s"'#]+)/);
    if (!match) continue;
    const reference = match[1];
    if (reference.startsWith("./") || reference.startsWith("docker://")) continue;
    if (!/@[0-9a-f]{40}$/.test(reference)) found.push({ line: index + 1, reference });
  }
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = new URL("../.github/workflows/", import.meta.url);
  const problems = readdirSync(directory)
    .filter((name) => /\.ya?ml$/.test(name))
    .flatMap((name) => mutableReferences(readFileSync(new URL(name, directory), "utf8"))
      .map(({ line, reference }) => `.github/workflows/${name}:${line} ${reference}`));
  if (problems.length) {
    console.error(`Pin these actions to a commit SHA, with the version in a comment:\n${problems.join("\n")}`);
    process.exit(1);
  }
}
