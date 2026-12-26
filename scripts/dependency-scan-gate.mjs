// Applies the policy of the image scan to the modules the Android TV app is built from. The
// lockfile comes from scripts/ci/shipped-dependencies.init.gradle, the report from Trivy.
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { blockingFindings, describeFinding } from "./image-scan-gate.mjs";

/** The `group:name:version` entries of a Gradle lockfile. */
export const lockedModules = (lockfile) => lockfile.split("\n")
  .filter((line) => line && !line.startsWith("#") && !line.startsWith("empty="))
  .map((line) => line.split("=")[0]);

/** Throws unless the report covers every module of the lockfile; returns what blocks. */
export function evaluateDependencies(lockfile, report) {
  const modules = lockedModules(lockfile);
  if (!modules.length) throw new Error("the lockfile lists no modules");
  const results = report?.Results ?? [];
  const scanned = new Set(results.flatMap((result) => result.Packages ?? []).map((item) => `${item.Name}:${item.Version}`));
  const missing = modules.filter((module) => !scanned.has(module));
  if (missing.length) throw new Error(`the scan is incomplete: it left out ${missing.length} of ${modules.length} modules, ${missing[0]} first`);
  return { modules: modules.length, blocking: blockingFindings(results) };
}

export function main([lockfile, report], env = process.env) {
  try {
    if (!lockfile || !report) throw new Error("usage: dependency-scan-gate.mjs <gradle.lockfile> <trivy report>");
    const { modules, blocking } = evaluateDependencies(readFileSync(lockfile, "utf8"), JSON.parse(readFileSync(report, "utf8")));
    if (blocking.length) {
      for (const item of blocking) console.error(describeFinding(item));
      throw new Error(`${blocking.length} fixable HIGH or CRITICAL vulnerabilities in the Android TV app's dependencies`);
    }
    const summary = `Android TV dependencies: ${modules} modules scanned, no fixable HIGH or CRITICAL finding.`;
    console.log(summary);
    if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`);
    return 0;
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 1;
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exitCode = main(process.argv.slice(2));
