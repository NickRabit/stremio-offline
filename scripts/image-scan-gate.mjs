// Decides whether the container image of a release may be tagged. Every platform has to be
// scanned at the digest that is published: `record` turns one Trivy report into evidence for
// one digest, and `verify-index` refuses an index holding anything without clean evidence.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const PLATFORMS = ["linux/amd64", "linux/arm64"];
const BLOCKING = new Set(["HIGH", "CRITICAL"]);
const PREDICATES = { SBOM: /^https:\/\/spdx\.dev\/Document/, provenance: /^https:\/\/slsa\.dev\/provenance\// };
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export const digestOf = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const assertDigest = (value, what) => {
  if (!DIGEST.test(value ?? "")) throw new Error(`${what} is not a sha256 digest: ${value || "(empty)"}`);
  return value;
};

/** The image manifests of an index by platform, each with the attestation manifest that describes it. */
export function indexPlatforms(index) {
  if (!Array.isArray(index?.manifests)) throw new Error("not an image index: it lists no manifests");
  // The platform counts too: an entry that names a real one can be pulled and run, whatever its label says.
  const isAttestation = (entry) => entry.annotations?.["vnd.docker.reference.type"] === "attestation-manifest"
    && entry.platform?.os === "unknown" && entry.platform.architecture === "unknown";
  const describes = (entry) => entry.annotations["vnd.docker.reference.digest"];
  const attestations = index.manifests.filter(isAttestation);
  const images = new Map();
  for (const entry of index.manifests.filter((item) => !isAttestation(item))) {
    const platform = `${entry.platform?.os}/${entry.platform?.architecture}`;
    if (images.has(platform)) throw new Error(`the index holds more than one image for ${platform}`);
    const digest = assertDigest(entry.digest, `the ${platform} manifest`);
    const own = attestations.filter((item) => describes(item) === digest);
    if (!own.length) throw new Error(`the ${platform} image carries no attestation manifest`);
    if (own.length > 1) throw new Error(`the ${platform} image carries more than one attestation manifest`);
    images.set(platform, { digest, attestation: assertDigest(own[0].digest, `the ${platform} attestation`) });
  }
  const listed = new Set([...images.values()].map((entry) => entry.digest));
  const stray = attestations.find((item) => !listed.has(describes(item)));
  if (stray) throw new Error(`the attestation ${stray.digest} describes no image of the index`);
  return images;
}

export function platformImage(index, platform) {
  const image = indexPlatforms(index).get(platform);
  if (!image) throw new Error(`the index holds no image for ${platform}`);
  return image;
}

/** Throws unless an attestation manifest carries both the SBOM and the build provenance. */
export function assertAttestations(manifest) {
  const types = (manifest?.layers ?? []).map((layer) => layer.annotations?.["in-toto.io/predicate-type"] ?? "");
  const missing = Object.keys(PREDICATES).filter((name) => !types.some((type) => PREDICATES[name].test(type)));
  if (missing.length) throw new Error(`the image was pushed without: ${missing.join(", ")}`);
}

/** The findings the policy blocks on, in an image or in the TV app's dependencies. */
export const blockingFindings = (results) => results.flatMap((result) => result.Vulnerabilities ?? [])
  .filter((item) => BLOCKING.has(item.Severity) && (item.FixedVersion || item.Status === "fixed"));

export const describeFinding = (item) =>
  `${item.Severity} ${item.VulnerabilityID} ${item.PkgName} ${item.InstalledVersion}, fixed in ${item.FixedVersion}`;

/** Checks that a Trivy report is a complete scan of `image@digest`; returns the evidence and what blocks. */
export function evaluateReport({ report, scanner, image, digest, platform }) {
  assertDigest(digest, "the scanned image");
  const reference = `${image}@${digest}`;
  if (report?.ArtifactName !== reference) {
    throw new Error(`the report describes ${report?.ArtifactName ?? "nothing"}, not ${reference}`);
  }
  const scanned = `linux/${report.Metadata?.ImageConfig?.architecture}`;
  if (scanned !== platform) throw new Error(`the report describes ${scanned}, not ${platform}`);
  const results = report.Results ?? [];
  for (const kind of ["os-pkgs", "lang-pkgs"]) {
    if (!results.some((result) => result.Class === kind && result.Packages?.length > 0)) {
      throw new Error(`the scan is incomplete: it found no ${kind}`);
    }
  }
  const database = scanner?.VulnerabilityDB?.UpdatedAt;
  if (!scanner?.Version || !database) throw new Error("the scanner or its vulnerability database is not identified");
  const blocking = blockingFindings(results);
  return { evidence: { platform, digest, scanner: scanner.Version, database, blocking: blocking.length }, blocking };
}

/** Checks an index against the scan evidence; returns the digest of each platform. */
export function verifyIndex(index, evidence) {
  const images = indexPlatforms(index);
  const extra = [...images.keys()].filter((platform) => !PLATFORMS.includes(platform));
  if (extra.length) throw new Error(`the index holds platforms no scan covers: ${extra.join(", ")}`);
  return Object.fromEntries(PLATFORMS.map((platform) => {
    const digest = images.get(platform)?.digest;
    if (!digest) throw new Error(`the index holds no image for ${platform}`);
    const scan = evidence.find((item) => item.digest === digest && item.platform === platform);
    if (!scan) throw new Error(`${platform} ${digest} was not scanned`);
    if (scan.blocking !== 0) throw new Error(`the scan of ${platform} ${digest} did not pass`);
    return [platform, digest];
  }));
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

const commands = {
  platform(indexFile, platform) {
    const image = platformImage(readJson(indexFile), platform);
    return `digest=${image.digest}\nattestation=${image.attestation}`;
  },
  attestations(manifestFile) {
    assertAttestations(readJson(manifestFile));
    return "The image carries an SBOM and build provenance.";
  },
  record(reportFile, scannerFile, image, digest, platform, evidenceFile) {
    const { evidence, blocking } = evaluateReport({
      report: readJson(reportFile), scanner: readJson(scannerFile), image, digest, platform,
    });
    if (blocking.length) {
      for (const item of blocking) console.error(describeFinding(item));
      throw new Error(`${blocking.length} fixable HIGH or CRITICAL vulnerabilities in ${platform} ${digest}`);
    }
    writeFileSync(evidenceFile, `${JSON.stringify(evidence)}\n`);
    return [
      `### Image scan: ${platform}`, "",
      `- digest: \`${digest}\``,
      `- Trivy ${evidence.scanner}, vulnerability database of ${evidence.database}`,
      "- fixable HIGH or CRITICAL findings: 0",
    ].join("\n");
  },
  "verify-index"(indexFile, evidenceDir) {
    const evidence = readdirSync(evidenceDir).filter((name) => name.endsWith(".json"))
      .map((name) => readJson(join(evidenceDir, name)));
    const digests = verifyIndex(readJson(indexFile), evidence);
    return [
      `index=${digestOf(readFileSync(indexFile))}`,
      ...PLATFORMS.map((platform) => `${platform.split("/")[1]}=${digests[platform]}`),
    ].join("\n");
  },
  "same-digest"(indexFile, expected) {
    const actual = digestOf(readFileSync(indexFile));
    if (actual !== assertDigest(expected, "the expected digest")) {
      throw new Error(`the registry holds ${actual}, not the verified ${expected}`);
    }
    return `The registry holds the verified ${expected}.`;
  },
};

/** Exported so a test can run a command without starting a process. */
export function main(argv) {
  const [name, ...args] = argv;
  const command = Object.hasOwn(commands, name ?? "") ? commands[name] : undefined;
  try {
    if (!command || args.length !== command.length || args.some((value) => !value)) {
      throw new Error(`usage: image-scan-gate.mjs ${Object.keys(commands).join("|")} with every argument set`);
    }
    console.log(command(...args));
    return 0;
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 1;
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exitCode = main(process.argv.slice(2));
