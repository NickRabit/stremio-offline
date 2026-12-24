// Writes the licence texts of every package the web bundle carries into the build output, so
// the interface ships them wherever it is served: the image, the desktop app, a plain build.
// Only production dependencies, followed transitively; dev tools never reach the bundle.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webDir = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const output = path.resolve(process.argv[2] ?? path.join(webDir, "dist", "third-party-licenses.txt"));

// A package whose `exports` hide its own package.json is found through the same lookup
// paths Node walks, upwards from the dependent.
const packageDirOf = (name, fromDir) => {
  const require = createRequire(path.join(fromDir, "package.json"));
  try {
    return path.dirname(require.resolve(`${name}/package.json`, { paths: [fromDir] }));
  } catch (error) {
    if (error?.code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
    const dir = require.resolve.paths(name)?.map((base) => path.join(base, name)).find((candidate) => existsSync(path.join(candidate, "package.json")));
    if (!dir) throw error;
    return dir;
  }
};

// The package ships WebAssembly made of libraries its own licence file does not name, and only
// its worker is bundled. The file kept here lists what is really in it.
const BY_HAND = { jassub: "2.5.38" };

const seen = new Map();
const visit = (name, fromDir) => {
  // Workspace packages are first-party and covered by the repository licence.
  if (name.startsWith("@stremio-offline/")) return;
  const dir = packageDirOf(name, fromDir);
  const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const key = `${manifest.name}@${manifest.version}`;
  if (seen.has(key)) return;
  const byHand = BY_HAND[manifest.name];
  if (byHand) {
    if (byHand !== manifest.version) throw new Error(`${key} is described in web/licences for ${byHand}; check what the new version contains.`);
    seen.set(key, { key, licence: manifest.license, texts: [readFileSync(path.join(webDir, "licences", `${manifest.name}.txt`), "utf8").trim()] });
    return;
  }
  const licenceFile = readdirSync(dir).find((file) => /^(licen[cs]e|copying|notice)(\.|$)/i.test(file));
  if (!licenceFile) throw new Error(`${key} ships no licence file; add its text by hand before releasing.`);
  const notices = readdirSync(dir).filter((file) => /^notice(\.|$)/i.test(file) && file !== licenceFile);
  const texts = [licenceFile, ...notices].map((file) => readFileSync(path.join(dir, file), "utf8").trim());
  seen.set(key, { key, licence: manifest.license ?? "see text", texts });
  for (const dependency of Object.keys(manifest.dependencies ?? {})) visit(dependency, dir);
};

const root = JSON.parse(readFileSync(path.join(webDir, "package.json"), "utf8"));
for (const dependency of Object.keys(root.dependencies ?? {})) visit(dependency, webDir);

// Not in the bundle: a package of the server that ships no licence file of its own. The image and
// the desktop app carry both, so its notice travels in the same file.
const saxes = JSON.parse(readFileSync(path.join(packageDirOf("saxes", path.join(webDir, "..", "server")), "package.json"), "utf8"));
const serverNotice = readFileSync(path.join(webDir, "licences", "saxes.txt"), "utf8").trim();

const entries = [...seen.values()].sort((a, b) => a.key.localeCompare(b.key));
const rule = "-".repeat(78);
const body = [
  "Third-party software in the Stremio Offline web interface",
  "",
  "The interface bundles the packages below. Each keeps its own licence, reproduced here.",
  "Stremio Offline itself is MIT-licensed; see LICENSE and docs/licensing.md in the repository.",
  "",
  ...entries.flatMap((entry) => [rule, `${entry.key} (${entry.licence})`, rule, "", ...entry.texts.flatMap((text) => [text, ""])]),
  rule, `${saxes.name}@${saxes.version} (${saxes.license}), used by the server`, rule, "", serverNotice, "",
].join("\n");
writeFileSync(output, body);
console.log(`third-party-licenses: ${entries.length} packages -> ${path.relative(process.cwd(), output)}`);
