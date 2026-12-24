// A release carries the Android TV APK, signed with the pinned certificate, or says in advance
// that it does not. `plan` decides that before anything is built; `certificate` checks what
// `apksigner verify --print-certs` printed for the finished APK.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function normalisePin(value) {
  const pin = (value ?? "").trim().replaceAll(":", "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pin)) {
    throw new Error("ANDROID_CERT_SHA256 must hold the SHA-256 of the release certificate; see docs/android-tv-development.md");
  }
  return pin;
}

export function planApk({ tag, withoutApk, hasKey, pin }) {
  if (!tag) throw new Error("no release tag was given");
  if (withoutApk && withoutApk === tag) return false;
  if (!hasKey) {
    throw new Error(`ANDROID_KEYSTORE_BASE64 is not set, so ${tag} would have no TV APK. To release without one on purpose, set the repository variable RELEASE_WITHOUT_APK to ${tag}`);
  }
  normalisePin(pin);
  return true;
}

/** Throws unless every signer `apksigner` lists, and at least one, uses the pinned certificate. */
export function assertCertificate(printed, pin) {
  const expected = normalisePin(pin);
  const found = [...printed.matchAll(/certificate SHA-256 digest:\s*([0-9a-f]+)/gi)].map((match) => match[1].toLowerCase());
  if (!found.length) throw new Error("apksigner reported no signing certificate");
  const wrong = found.find((digest) => digest !== expected);
  if (wrong) throw new Error(`the APK is signed with certificate ${wrong}, not the pinned ${expected}; refusing to publish it`);
}

export function main(argv, env = process.env) {
  try {
    if (argv[0] === "plan") {
      const apk = planApk({
        tag: env.GITHUB_REF_NAME, withoutApk: env.RELEASE_WITHOUT_APK, hasKey: env.HAS_KEY === "true", pin: env.ANDROID_CERT_SHA256,
      });
      if (!apk) console.error(`::notice title=No TV APK::RELEASE_WITHOUT_APK names ${env.GITHUB_REF_NAME}, so this release has no TV APK on purpose.`);
      console.log(`apk=${apk}`);
    } else if (argv[0] === "certificate" && argv[1]) {
      assertCertificate(readFileSync(argv[1], "utf8"), env.ANDROID_CERT_SHA256);
      console.log("The APK is signed with the pinned certificate.");
    } else {
      throw new Error("usage: apk-policy.mjs plan | certificate <apksigner output>");
    }
    return 0;
  } catch (error) {
    console.error(`::error::${error.message}`);
    return 1;
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exitCode = main(process.argv.slice(2));
