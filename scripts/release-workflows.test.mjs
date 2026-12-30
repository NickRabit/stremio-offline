// The scripts only protect a release while the workflows keep calling them in the right place.
// The publishing step itself runs here, with a stand-in `docker`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const workflow = (name) => parse(readFileSync(join(ROOT, ".github/workflows", name), "utf8"));
const image = workflow("image.yml").jobs;
const release = workflow("release.yml").jobs;
const step = (job, name) => {
  const found = job.steps.find((item) => item.name === name);
  assert.ok(found, `no step "${name}"`);
  return found;
};
const scanStep = (job) => job.steps.find((item) => item.uses?.startsWith("aquasecurity/trivy-action@"));
const digest = (letter) => `sha256:${letter.repeat(64)}`;

test("the image and the desktop apps carry the same FFmpeg, whose source a release attaches", () => {
  const files = ["Dockerfile", ...["", "-win", "-linux"].map((name) => `desktop/scripts/build-ffmpeg${name}.sh`)];
  const pins = files.map((file) => {
    const text = readFileSync(join(ROOT, file), "utf8");
    return [/FFMPEG_VERSION=(\d[\d.]+)/, /FFMPEG_SHA256=([0-9a-f]{64})/].map((pin) => pin.exec(text)?.[1]);
  });
  for (const [index, pin] of pins.entries()) {
    assert.ok(pin.every(Boolean), files[index]);
    assert.deepEqual(pin, pins[0], files[index]);
  }
});

test("no tag is applied unless both scans succeeded", () => {
  assert.deepEqual(image.scan.strategy.matrix.platform, ["linux/amd64", "linux/arm64"]);
  assert.ok(image.manifest.needs.includes("scan"));
  assert.match(image.manifest.if, /&& needs\.scan\.result == 'success' &&/);
  assert.match(image["docker-hub"].if, /needs\.manifest\.result == 'success'/);
  for (const job of [image.scan, image.manifest]) {
    for (const item of [job, ...job.steps]) assert.equal(item["continue-on-error"], undefined);
  }
  for (const item of image.scan.steps) assert.equal(item.if, undefined);
});

test("a GitHub release waits for the image and the attestations", () => {
  assert.equal(release.image.uses, "./.github/workflows/image.yml");
  for (const job of ["attest", "release"]) {
    assert.ok(release[job].needs.includes("image"));
    assert.equal(release[job].if, undefined);
  }
  assert.ok(release.release.needs.includes("attest"));
});

test("a GitHub release does not wait for a Mac, and the macOS app follows it", () => {
  const waitsFor = (name, seen = new Set()) => {
    for (const need of [release[name].needs ?? []].flat()) if (!seen.has(need)) waitsFor(need, seen.add(need));
    return seen;
  };
  for (const [name, job] of Object.entries(release)) {
    if (/^(macos|xcode)/.test(job["runs-on"] ?? "")) assert.ok(!waitsFor("release-notes").has(name), name);
  }
  assert.ok(waitsFor("release-macos").has("release"));
  assert.ok(waitsFor("release-macos").has("release-notes"), "one job at a time edits the notes");
  // The release takes every release-* artifact, and a Mac that was quick must not change what it finds.
  const upload = release.desktop.steps.find((item) => item.uses?.startsWith("actions/upload-artifact@")).with.name;
  assert.ok(!upload.startsWith("release-"));
  for (const job of ["attest-macos", "release-macos"]) {
    assert.ok(release[job].steps.some((item) => item.uses?.startsWith("actions/download-artifact@") && item.with.name === upload), job);
  }
  assert.match(step(release["release-macos"], "Attach the macOS app").run, /\.dmg$/, "the disk image goes last");
});

test("a GitHub release waits for the scan of the TV app's dependencies", () => {
  assert.equal(release["android-dependencies"].uses, "./.github/workflows/android-dependencies.yml");
  assert.equal(release["android-dependencies"].if, undefined);
  for (const job of ["attest", "release"]) assert.ok(release[job].needs.includes("android-dependencies"));
});

test("the release scan keeps the policy and the scanner of the weekly scan", () => {
  const { "runtime-image": weeklyJob, "android-dependencies": weeklyDependencies } = workflow("security.yml").jobs;
  const weekly = scanStep(weeklyJob).with;
  const gate = scanStep(image.scan).with;
  for (const key of ["scanners", "vuln-type", "severity", "ignore-unfixed", "version"]) assert.equal(gate[key], weekly[key], key);
  assert.equal(gate["image-ref"], "${{ env.IMAGE }}@${{ steps.pushed.outputs.digest }}");
  assert.deepEqual(weeklyJob.strategy.matrix.include.map(({ platform }) => platform), image.scan.strategy.matrix.platform);

  const dependencies = scanStep(workflow("android-dependencies.yml").jobs.scan).with;
  for (const key of ["scanners", "severity", "ignore-unfixed", "version"]) assert.equal(dependencies[key], gate[key], key);
  assert.equal(weeklyDependencies.uses, "./.github/workflows/android-dependencies.yml");
});

test("the scanner cannot write packages, and only the attesting jobs can sign", () => {
  assert.deepEqual(image.scan.permissions, { contents: "read", packages: "read" });
  const signing = (jobs) => Object.keys(jobs).filter((name) => jobs[name].permissions?.["id-token"]);
  assert.deepEqual(signing(release), ["attest", "attest-macos"]);
  assert.deepEqual(signing(image), []);
  for (const job of ["attest", "attest-macos"]) assert.equal(release[job].permissions.contents, "read");
});

test("no workflow asks for Apple's certificate, which stays on one Mac", () => {
  const folder = join(ROOT, ".github/workflows");
  for (const name of readdirSync(folder)) {
    assert.doesNotMatch(readFileSync(join(folder, name), "utf8"), /secrets\.MACOS_|CSC_LINK|CSC_KEY_PASSWORD/, name);
  }
});

test("the TV certificate is decided on before anything is built, and checked on the APK", () => {
  assert.equal(release.image.needs, "version");
  assert.match(step(release.version, "Decide on the TV APK").run, /apk-policy\.mjs plan/);
  const build = step(release.android, "Build and verify the signed APK").run;
  assert.ok(build.indexOf("apk-policy.mjs certificate") > 0);
  assert.ok(build.indexOf("apk-policy.mjs certificate") < build.indexOf("release-assets"));
});

test("the checksums artifact is not one of the packages it describes", () => {
  const uses = (job, action) => job.steps.filter((item) => item.uses?.startsWith(`actions/${action}@`)).map((item) => item.with);
  const [{ name }] = uses(release.attest, "upload-artifact");
  assert.equal(uses(release.attest, "download-artifact")[0].pattern, "release-*");
  assert.ok(!name.startsWith("release-"));
  assert.ok(uses(release.release, "download-artifact").some((item) => item.name === name));
});

test("a published release is not built again", { skip: process.platform === "win32" }, () => {
  const { run } = step(release.version, "Refuse to build a published release again");
  const status = (answer, code) => {
    const root = mkdtempSync(join(tmpdir(), "published-"));
    writeFileSync(join(root, "gh"), `#!/usr/bin/env bash\necho "${answer}"\nexit ${code}\n`);
    chmodSync(join(root, "gh"), 0o755);
    return spawnSync("bash", ["-e", "-c", run], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, GITHUB_REF_NAME: "v1.2.3" } }).status;
  };
  assert.equal(status("release not found", 1), 0);
  assert.equal(status("0", 0), 0);
  assert.equal(status("12", 0), 1);
  assert.equal(status("HTTP 502", 1), 1);
});

test("a release reuses only the CI run of a push to main", { skip: process.platform === "win32" }, () => {
  const { run } = image.gate.steps.find((item) => item.id === "gate");
  const reuse = (...runs) => {
    const root = mkdtempSync(join(tmpdir(), "gate-"));
    writeFileSync(join(root, "runs.json"), JSON.stringify({ workflow_runs: runs }));
    // Answers like `gh api`: the step's own --jq over what GitHub would return.
    writeFileSync(join(root, "gh"), `#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = --jq ] && query="$2"; shift; done\njq -r "$query" "${root}/runs.json"\n`);
    chmodSync(join(root, "gh"), 0o755);
    const output = join(root, "output");
    writeFileSync(output, "");
    const { status } = spawnSync("bash", ["-c", run], {
      env: { ...process.env, PATH: `${root}:${process.env.PATH}`, GITHUB_OUTPUT: output, GITHUB_SHA: "abc", GITHUB_REPOSITORY: "o/r" },
    });
    return status === 0 ? readFileSync(output, "utf8").trim() : `exit ${status}`;
  };
  const main = { status: "completed", conclusion: "success", event: "push", head_branch: "main" };
  const pull = { ...main, event: "pull_request" };
  assert.equal(reuse(main), "reuse=true");
  assert.equal(reuse(pull), "reuse=false");
  assert.equal(reuse({ ...main, head_branch: "other" }), "reuse=false");
  assert.equal(reuse({ ...main, conclusion: "failure" }, pull), "exit 1");
  assert.equal(reuse(), "reuse=false");
});

/** Runs the manifest job's two publishing steps the way GitHub does: the second only after the first. */
function publish(scans) {
  const root = mkdtempSync(join(tmpdir(), "publish-"));
  const platforms = { amd64: digest("a"), arm64: digest("b") };
  const manifests = Object.entries(platforms).flatMap(([architecture, value]) => [
    { digest: value, platform: { os: "linux", architecture } },
    { digest: digest("f"), platform: { os: "unknown", architecture: "unknown" }, annotations: { "vnd.docker.reference.type": "attestation-manifest", "vnd.docker.reference.digest": value } },
  ]);
  writeFileSync(join(root, "registry.json"), JSON.stringify({ manifests }));
  mkdirSync(join(root, "digests"));
  for (const letter of ["c", "d"]) writeFileSync(join(root, "digests", letter.repeat(64)), "");
  mkdirSync(join(root, "evidence"));
  for (const [name, scan] of Object.entries(scans(platforms))) writeFileSync(join(root, "evidence", `${name}.json`), JSON.stringify(scan));
  writeFileSync(join(root, "docker"), `#!/usr/bin/env bash
if [[ " $* " == *" --dry-run "* ]]; then cat "$RUNNER_TEMP/registry.json"; echo; exit 0; fi
if [ "$3" = inspect ]; then cat "$RUNNER_TEMP/registry.json"; exit 0; fi
echo "$*" >> "$RUNNER_TEMP/tagged"
`);
  chmodSync(join(root, "docker"), 0o755);
  const output = join(root, "output");
  writeFileSync(output, "");
  const run = (name, env = {}) => spawnSync("bash", ["-e", "-c", step(image.manifest, name).run.replaceAll("/tmp/digests", join(root, "digests"))], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, PATH: `${root}:${process.env.PATH}`, RUNNER_TEMP: root, GITHUB_OUTPUT: output, GITHUB_SHA: "abc", IMAGE: "ghcr.io/x/y", TAGS: "1.2.3 1.2", ...env },
  });
  const check = run("Check that both images were scanned");
  if (check.status === 0) {
    const index = readFileSync(output, "utf8").match(/^index=(.*)$/m)[1];
    const push = run("Create and push the image index", { INDEX_DIGEST: index });
    assert.equal(push.status, 0, push.stderr);
  }
  const tagged = join(root, "tagged");
  return { status: check.status, stderr: check.stderr, tagged: existsSync(tagged) ? readFileSync(tagged, "utf8") : "" };
}

const clean = (platforms) => ({
  amd64: { platform: "linux/amd64", digest: platforms.amd64, blocking: 0 },
  arm64: { platform: "linux/arm64", digest: platforms.arm64, blocking: 0 },
});
// The steps are bash for the Linux runner that publishes.
const posix = { skip: process.platform === "win32" };

test("the publishing step tags an image both of whose scans passed", posix, () => {
  const { status, tagged } = publish(clean);
  assert.equal(status, 0);
  assert.match(tagged, /-t ghcr\.io\/x\/y:latest -t ghcr\.io\/x\/y:abc -t ghcr\.io\/x\/y:1\.2\.3 -t ghcr\.io\/x\/y:1\.2 /);
});

test("a missing, failed or foreign scan leaves no tag behind", posix, () => {
  const refused = [
    () => ({}),
    (platforms) => ({ amd64: clean(platforms).amd64 }),
    (platforms) => ({ ...clean(platforms), arm64: { ...clean(platforms).arm64, blocking: 2 } }),
    (platforms) => ({ ...clean(platforms), arm64: { ...clean(platforms).arm64, digest: digest("e") } }),
  ];
  for (const scans of refused) {
    const { status, stderr, tagged } = publish(scans);
    assert.equal(status, 1);
    assert.match(stderr, /was not scanned|did not pass/);
    assert.equal(tagged, "");
  }
});
