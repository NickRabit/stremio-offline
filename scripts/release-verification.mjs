// What a user needs to check a download: SHA256SUMS over the exact files a release attaches,
// and the section of the release notes with the image digests and the commands.
import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const REPOSITORY = "NickRabit/stremio-offline";
const HEADING = "## Verify this release";

async function sha256(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

export function expectedPackages(version, apk) {
  return [
    `Stremio-Offline-${version}-x64-unsigned-setup.exe`,
    `Stremio-Offline-${version}-x64-unsigned.zip`,
    `Stremio-Offline-${version}-x86_64-unsigned.AppImage`,
    `stremio-offline_${version}_amd64-unsigned.deb`,
    ...(apk ? [`stremio-offline-tv-${version}.apk`] : []),
  ];
}

/** The macOS app, which a release gets on its own once GitHub has had a Mac for it. */
export const expectedMacPackages = (version) => [
  `Stremio-Offline-${version}-arm64-unsigned.dmg`,
  `Stremio-Offline-${version}-arm64-unsigned.zip`,
];

/** The source archives of FFmpeg and what is built into it, attached beside the packages. */
const SOURCE_ARCHIVE = /^(?:ffmpeg-[\d.]+\.tar\.xz|(?:openssl|nv-codec-headers)-[\d.]+\.tar\.gz)$/;

/** Throws when a package is missing, or when there is a file nobody planned: everything here gets
 *  a checksum, an attestation and a place on the release page. */
export function assertPackages(names, version, apk) {
  const unplanned = apk ? undefined : names.find((name) => name.endsWith(".apk"));
  if (unplanned) throw new Error(`the release was planned without an APK but has ${unplanned}`);
  assertExactly(names, expectedPackages(version, apk));
}

export const assertMacPackages = (names, version) => assertExactly(names, expectedMacPackages(version));

function assertExactly(names, expected) {
  const missing = expected.filter((name) => !names.includes(name));
  if (missing.length) throw new Error(`the release is missing ${missing.join(", ")}`);
  const unknown = names.filter((name) => !expected.includes(name) && !SOURCE_ARCHIVE.test(name));
  if (unknown.length) throw new Error(`the release has files nobody planned: ${unknown.join(", ")}`);
}

/**
 * Digests by file name. Several package jobs stage the same FFmpeg source archive; only one copy
 * is attached, so two files with one name have to be the same bytes.
 */
export async function checksums(directory) {
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
  const digests = new Map();
  for (const [index, digest] of (await Promise.all(files.map(sha256))).entries()) {
    const name = basename(files[index]);
    if (/[\s\\]/.test(name)) throw new Error(`a release file name may not hold a space or a backslash: ${name}`);
    if (name.startsWith("SHA256SUMS")) throw new Error(`${name} is a checksums file, not a release file`);
    if (digests.has(name) && digests.get(name) !== digest) throw new Error(`two different files are both named ${name}`);
    digests.set(name, digest);
  }
  if (!digests.size) throw new Error(`no files in ${directory}`);
  return digests;
}

export const formatChecksums = (digests) =>
  [...digests].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, digest]) => `${digest}  ${name}\n`).join("");

export function verificationNotes({ tag, apk, index, amd64, arm64 }) {
  for (const [name, digest] of Object.entries({ index, amd64, arm64 })) {
    if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? "")) throw new Error(`the ${name} image digest is missing`);
  }
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? "")) throw new Error(`not a release tag: ${tag}`);
  const flags = `--repo ${REPOSITORY} --signer-workflow ${REPOSITORY}/.github/workflows/release.yml --source-ref refs/tags/${tag}`;
  return `
${HEADING}

\`SHA256SUMS\` lists the checksums of the files attached here. The macOS app is added a little later and has its own list, \`SHA256SUMS-macos\`. To check that a file was built by this repository's release workflow from \`${tag}\`, use the [GitHub CLI](https://cli.github.com/):

\`\`\`bash
gh attestation verify <file> ${flags}
\`\`\`

The Docker image has the same digests on Docker Hub and on GHCR. Both platforms were scanned at these digests before they were tagged:

| Image | Digest |
| --- | --- |
| index (what a tag points at) | \`${index}\` |
| linux/amd64 | \`${amd64}\` |
| linux/arm64 | \`${arm64}\` |

\`\`\`bash
gh attestation verify oci://ghcr.io/nickrabit/stremio-offline@${index} ${flags}
\`\`\`

${apk ? "" : "This release has no Android TV APK. That was decided before it was built.\n\n"}[SECURITY.md](https://github.com/${REPOSITORY}/blob/main/SECURITY.md#checking-a-download) explains what these checks prove and what they do not.
`;
}

/** The notes with the section added, unless a rerun finds it there already. */
export const appendNotes = (body, section) =>
  body.split(/\r?\n/).includes(HEADING) ? body : `${body.trimEnd()}\n${section}`;

export async function main(argv, env = process.env) {
  try {
    const [command, source, output] = argv;
    if (command === "checksums" && source && output) {
      const digests = await checksums(source);
      if (env.VERSION) {
        if (!["true", "false"].includes(env.APK)) throw new Error("APK must say whether the release has one");
        assertPackages([...digests.keys()], env.VERSION, env.APK === "true");
      }
      writeFileSync(output, formatChecksums(digests));
      console.log(formatChecksums(digests));
    } else if (command === "checksums-macos" && source && output) {
      if (!env.VERSION) throw new Error("VERSION must name the release");
      const digests = await checksums(source);
      assertMacPackages([...digests.keys()], env.VERSION);
      writeFileSync(output, formatChecksums(digests));
      console.log(formatChecksums(digests));
    } else if (command === "notes" && source) {
      if (!["true", "false"].includes(env.APK)) throw new Error("APK must say whether the release has one");
      const section = verificationNotes({
        tag: env.GITHUB_REF_NAME, apk: env.APK === "true", index: env.INDEX_DIGEST, amd64: env.AMD64_DIGEST, arm64: env.ARM64_DIGEST,
      });
      writeFileSync(source, appendNotes(readFileSync(source, "utf8"), section));
    } else {
      throw new Error("usage: release-verification.mjs checksums|checksums-macos <directory> <output> | notes <file>");
    }
    return 0;
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 1;
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exitCode = await main(process.argv.slice(2));
