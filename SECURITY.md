# Security Policy

## Supported versions

The latest code on `main` and the most recent GitHub Release are supported.
Older tags, ad-hoc images and desktop builds that did not come from a release
are not.

## Reporting a vulnerability

Do not open a public issue for a problem that could expose a NAS or a
computer running the desktop app, session cookies, or tokens stored in addon
URLs.

Use [GitHub private vulnerability reporting](https://github.com/NickRabit/stremio-offline/security/advisories/new)
instead. If that form is unavailable, contact the maintainer through GitHub.

Please include:

- the version: image tag, app version or git commit
- the deployment (Docker Compose, Synology Container Manager, macOS app, Windows app, other)
- steps to reproduce
- the impact you expect

You should hear back within a week. A fix, a workaround, or a reason it will
not be treated as a vulnerability will follow once the report is understood.

## Automated checks

- GitHub secret scanning checks for supported credential patterns and push
  protection can stop a detected secret before it enters the repository.
- GitHub CodeQL scans the JavaScript and TypeScript workspaces and the
  workflows (`.github/workflows/codeql.yml`).
- zizmor and actionlint check the workflows on every pull request. actionlint
  also runs shellcheck over the scripts inside them.
- A weekly workflow builds the final runtime image for `linux/amd64` and
  `linux/arm64` and scans its operating system packages and bundled libraries
  with Trivy. Fixable `HIGH` and `CRITICAL` findings fail the workflow after the
  SARIF report has been uploaded to code scanning.
- Trivy checks the libraries inside the Android TV app with the same policy, for
  every change to the app, every week and before a release
  (`.github/workflows/android-dependencies.yml`). Gradle lists what goes into the
  release APK, and a scan that leaves any of it out fails.
- A release scans the `linux/amd64` and `linux/arm64` images with the same
  policy, at the digests it is about to publish. No tag and no GitHub Release
  appears until both scans have passed.

Review findings in **Security -> Code scanning**. Do not copy exploit details,
secret values or sensitive source excerpts into public issues, workflow
summaries or ordinary artifacts. Suppress a finding only with a narrow scanner
rule that records the reason, owner and review or expiry date. A scanner
failure or an incomplete upload is not a clean result.

What the checks do not cover: no scanner reads the Kotlin code of the Android TV
app. CodeQL supports Kotlin only up to 2.4.2x and only while watching a real
build, and the app is built with a newer Kotlin; the
[roadmap](docs/roadmap.md#security-assurance-and-release-supply-chain) says what
it waits for. CodeQL does not read the Python of the Kodi add-on either. The
weekly scan builds fresh images from `main`; it does not scan the images already
published. Trivy reads the image's Ubuntu packages and Node.js packages. It does
not recognise the Node.js program itself, which is copied into the image, FFmpeg,
which is built in it, or the libraries bundled into the web interface. FFmpeg's
own list is at <https://ffmpeg.org/security.html>. For the Android TV app it reads the
libraries that go into the APK, not the plugins that build it. Nothing scans the
desktop installers. The Trivy policy leaves out
vulnerabilities without a fix and fails on every remaining `HIGH` or
`CRITICAL` finding, new or old.

To update the scanner, review the Trivy action release and its pinned setup
dependency, update the action commit and commented version, review the selected
Trivy version and its release notes, then run **Security scan** manually before
merging. `security.yml`, `image.yml` and `android-dependencies.yml` have to name the
same version; a test in CI compares them. Dependabot does not update the versions
of zizmor and actionlint in `ci.yml`. The vulnerability database updates on every run. GitHub can delay a
scheduled run or disable schedules after a period without repository activity,
so maintainers should also run the workflow manually after quiet periods and
check the latest successful run.

## Checking a download

This applies to releases whose notes have a **Verify this release** section.
Older releases have no checksums file and no attestations.

`SHA256SUMS` on the release lists the attached files, and `SHA256SUMS-macos` those of the
macOS app. Releases up to 0.9.28 have everything in `SHA256SUMS`. In the folder with your
download:

```bash
sha256sum --check --ignore-missing SHA256SUMS
```

On a Mac use `shasum -a 256 --check --ignore-missing SHA256SUMS-macos`. On Windows,
compare the output of `Get-FileHash <file>` with the line in the file.

A checksum shows that the download arrived whole. To check where it came from,
install the [GitHub CLI](https://cli.github.com/), sign in with `gh auth login`
and ask for the attestation, with the version you downloaded in place of
`vX.Y.Z`:

```bash
gh attestation verify <file> \
  --repo NickRabit/stremio-offline \
  --signer-workflow NickRabit/stremio-offline/.github/workflows/release.yml \
  --source-ref refs/tags/vX.Y.Z
```

It succeeds only when this repository's release workflow, running for that tag,
published exactly those bytes. The same command checks the Docker image; the
release notes give the digest, which is the same on GHCR and on Docker Hub:

```bash
gh attestation verify oci://ghcr.io/nickrabit/stremio-offline@sha256:<index digest> \
  --repo NickRabit/stremio-offline \
  --signer-workflow NickRabit/stremio-offline/.github/workflows/release.yml \
  --source-ref refs/tags/vX.Y.Z
```

To run exactly the image you checked, put that digest in your compose file:
`ghcr.io/nickrabit/stremio-offline@sha256:<index digest>`.

The image also carries a list of what is in it (SBOM) and a record of how it
was built:

```bash
docker buildx imagetools inspect ghcr.io/nickrabit/stremio-offline:X.Y.Z --format '{{json .SBOM}}'
docker buildx imagetools inspect ghcr.io/nickrabit/stremio-offline:X.Y.Z --format '{{json .Provenance}}'
```

If a signed macOS app was added to a release later, its checksums are in
`SHA256SUMS-macos-signed`. It is built and signed on the maintainer's Mac, so it has
no attestation. Apple's signature takes its place, and macOS checks it by itself.

An attestation says which workflow, commit and digest belong together. It does
not say the code is free of mistakes, and it is not a code signature:
macOS and Windows still warn about a desktop app with `-unsigned` in its name.

## What this project is careful about

[The threat model](docs/threat-model.md) goes further: who might attack, what
stands in the way, with the code and tests behind it, and what is out of scope.

- Addon code never runs here. The server only reads JSON APIs.
- Manifests and streams that point at private networks are blocked unless you
  set `ALLOW_PRIVATE_ADDONS=1` or list hosts in `ALLOW_ADDON_HOSTS`.
- There is no default account. The first visitor creates one; the desktop app
  accepts that only on the computer it runs on. Passwords are stored as scrypt
  hashes.
- Session cookies become `Secure` when the server sees HTTPS
  (`X-Forwarded-Proto: https`). Do not publish the app on the open internet
  over plain HTTP. [Post-quantum readiness](docs/post-quantum.md) covers the
  proxy's key exchange and which parts of the app are already quantum-safe.
- Logs keep stream URLs down to scheme and host. Tokens and passwords are not
  written.

Reports about SSRF, authentication bypass, cookie theft, path traversal, and
token leakage are especially useful.
