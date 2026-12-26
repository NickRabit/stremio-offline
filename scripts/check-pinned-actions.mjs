// Every action a workflow or a local composite action runs is pinned to a commit, and every
// container action to a digest, so a moved or hijacked tag cannot change what runs with the
// repository's secrets. Dependabot keeps the pins and their version comments current.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseAllDocuments } from "yaml";

/** Whether one `uses:` value can change without the file changing. A local action counts as pinned
 *  only under `.github`, where `actionFiles` reads what it runs. */
export function isMutable(reference) {
  if (reference.startsWith("./")) return !reference.startsWith("./.github/") || reference.split("/").includes("..");
  if (reference.startsWith("docker://")) return !/@sha256:[0-9a-fA-F]{64}$/.test(reference);
  return !/@[0-9a-fA-F]{40}$/.test(reference);
}

/** Every `uses:` value, and every `docker://` image of an action manifest, in a YAML source, however it is written: block or flow mappings, quoted
 *  keys, values on the next line. A key whose value is not a string is reported as it is. */
export function mutableReferences(source) {
  const found = [];
  const visit = (node) => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "uses") {
        if (typeof value !== "string" || isMutable(value.trim())) found.push(String(value));
      } else if (key === "image" && typeof value === "string" && value.trim().startsWith("docker://")) {
        if (isMutable(value.trim())) found.push(value);
      } else {
        visit(value);
      }
    }
  };
  for (const document of parseAllDocuments(source)) {
    if (document.errors.length) throw new Error(document.errors[0].message);
    visit(document.toJS());
  }
  return found;
}

/** The workflows and every local action manifest under `.github`. */
export function actionFiles(root) {
  const files = [];
  const walk = (directory) => {
    if (!existsSync(directory)) return;
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.ya?ml$/.test(name) && (directory.endsWith(join(".github", "workflows")) || /^action\.ya?ml$/.test(name))) files.push(path);
    }
  };
  walk(join(root, ".github"));
  return files;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const problems = actionFiles(root).flatMap((file) =>
    mutableReferences(readFileSync(file, "utf8")).map((reference) => `${relative(root, file)}: ${reference}`));
  if (problems.length) {
    console.error(`Pin these to a commit SHA (an image to a sha256 digest), with the version in a comment, and keep local actions under .github:\n${problems.join("\n")}`);
    process.exit(1);
  }
}
