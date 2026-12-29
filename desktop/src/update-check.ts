/** Where the newest release of this project is announced. */
export const UPDATE_FEED_URL = "https://api.github.com/repos/NickRabit/stremio-offline/releases/latest";

/** Releases are linked only here, so a feed entry that answers with anything else is not trusted. */
const RELEASE_URL_PREFIX = "https://github.com/NickRabit/stremio-offline/releases/";

export interface Release {
  version: string;
  url: string;
}

/** The three numbers of a plain `x.y.z` (a leading `v` is the tag's habit), or null for anything
 *  else -- a pre-release, a build suffix, a word. */
export function parseVersion(value: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isNewer(a: [number, number, number], b: [number, number, number]): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return false;
}

/** What a computer installs from a release, as the release workflow names it, signed or not. */
const DOWNLOADS: Partial<Record<NodeJS.Platform, (version: string) => string[]>> = {
  darwin: (version) => [`Stremio-Offline-${version}-arm64.dmg`, `Stremio-Offline-${version}-arm64-unsigned.dmg`],
  win32: (version) => [`Stremio-Offline-${version}-x64-setup.exe`, `Stremio-Offline-${version}-x64-unsigned-setup.exe`],
  linux: (version) => [`Stremio-Offline-${version}-x86_64-unsigned.AppImage`, `stremio-offline_${version}_amd64-unsigned.deb`],
};

/** Whether the release already carries the app for this computer. The files are attached after the
 *  release appears, and the one for macOS may come hours later. */
export function hasDownload(json: unknown, version: string, platform: NodeJS.Platform): boolean {
  const names = DOWNLOADS[platform]?.(version);
  if (!names) return true;
  const assets = (json as { assets?: unknown } | null)?.assets;
  return Array.isArray(assets) && assets.some((asset: { name?: unknown; state?: unknown } | null) =>
    typeof asset?.name === "string" && names.includes(asset.name) && asset.state === "uploaded");
}

/** The release a GitHub feed entry names, or null when it is a draft, a pre-release, malformed
 *  or points somewhere other than this project's releases. */
export function readRelease(json: unknown): Release | null {
  if (typeof json !== "object" || json === null) return null;
  const record = json as Record<string, unknown>;
  if (record.draft === true || record.prerelease === true) return null;
  const version = record.tag_name;
  const url = record.html_url;
  if (typeof version !== "string" || typeof url !== "string") return null;
  if (!url.startsWith(RELEASE_URL_PREFIX)) return null;
  const parsed = parseVersion(version);
  // The page shows a version, not a tag.
  return parsed ? { version: parsed.join("."), url } : null;
}

/** The release behind `feedUrl` when it is newer than the running app and can be downloaded, else null. Answers null
 *  rather than throwing for every failure: an update notice is never worth an error. */
export async function checkForUpdate(
  current: string,
  fetchImpl: typeof fetch,
  feedUrl: string,
  timeoutMs = 5_000,
  platform: NodeJS.Platform = process.platform,
): Promise<Release | null> {
  const running = parseVersion(current);
  if (!running) return null;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(feedUrl, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": `Stremio-Offline/${current}` },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) return null;
    const body: unknown = await response.json();
    const release = readRelease(body);
    if (!release || !hasDownload(body, release.version, platform)) return null;
    const published = parseVersion(release.version);
    return published && isNewer(published, running) ? release : null;
  } catch {
    return null;
  }
}
