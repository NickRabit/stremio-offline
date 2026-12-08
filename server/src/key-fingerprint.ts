import { scryptSync } from "node:crypto";

const fingerprints = new Map<string, string>();

/** Names an API key inside cache keys without keeping the secret there. */
export const keyFingerprint = (apiKey: string): string => {
  let fingerprint = fingerprints.get(apiKey);
  if (!fingerprint) {
    fingerprint = scryptSync(apiKey, "stremio-offline:tmdb-key", 6).toString("hex");
    if (fingerprints.size >= 8) fingerprints.clear();
    fingerprints.set(apiKey, fingerprint);
  }
  return fingerprint;
};
