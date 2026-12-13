import { MediaServerError } from "./media-server-types.js";
import { SecretVault } from "./media-server-secrets.js";
import type { TrackerProvider, TrackerTokens } from "./trackers/types.js";

export interface TrackerSecretBinding {
  userId: string;
  provider: TrackerProvider;
  serviceUserId: string;
}

const invalid = (message: string): MediaServerError => new MediaServerError("invalid-input", message);
const TOKENS_MAX_BYTES = 8 * 1024;

function checkTrackerBinding(binding: TrackerSecretBinding): void {
  if (typeof binding !== "object" || binding === null) throw invalid("The tracker secret binding is malformed.");
  if (binding.provider !== "trakt") throw invalid("The tracker secret provider is malformed.");
  for (const value of [binding.userId, binding.serviceUserId]) {
    if (typeof value !== "string" || value.length === 0 || value.length > 512) {
      throw invalid("The tracker secret binding identity is malformed.");
    }
  }
}

function parseTokens(value: string): TrackerTokens {
  if (Buffer.byteLength(value, "utf8") > TOKENS_MAX_BYTES) throw invalid("The tracker token pair is too large.");
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw invalid("The tracker token pair is malformed."); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid("The tracker token pair is malformed.");
  const tokens = parsed as Record<string, unknown>;
  if (typeof tokens.accessToken !== "string" || typeof tokens.refreshToken !== "string" || typeof tokens.expiresAt !== "string") {
    throw invalid("The tracker token pair is malformed.");
  }
  return tokens as unknown as TrackerTokens;
}

export class TrackerSecrets extends SecretVault<TrackerSecretBinding> {
  constructor(directory: string, keyFile: string | undefined) {
    super(directory, keyFile, {
      purpose: "tracker-secret",
      check: checkTrackerBinding,
      parts: (binding) => [binding.userId, binding.provider, binding.serviceUserId],
    });
  }

  protected override prepareValue(_binding: TrackerSecretBinding, value: string): string {
    parseTokens(value);
    return value;
  }

  protected override unwrapValue(_binding: TrackerSecretBinding, value: string): string {
    parseTokens(value);
    return value;
  }
}
