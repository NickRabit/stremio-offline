import type { OnlineDrm, OnlineSourceRef } from "./types.js";

export const ONLINE_DRM: readonly OnlineDrm[] = ["widevine", "fairplay"];

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

/** Whether an addon named an online source at all, readable or not. Such a row is never an ordinary one. */
export const claimsOnline = (stream: { onlineSource?: unknown }): boolean => stream.onlineSource !== undefined && stream.onlineSource !== null;

export function onlineSourceOf(stream: { onlineSource?: unknown } | undefined): OnlineSourceRef | undefined {
  const value = stream?.onlineSource;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  if (source.version !== 1 || (source.kind !== "online-clear" && source.kind !== "online-drm")) return undefined;
  if (typeof source.provider !== "string" || !IDENTIFIER.test(source.provider)) return undefined;
  if (typeof source.sourceId !== "string" || !IDENTIFIER.test(source.sourceId)) return undefined;
  if (typeof source.assetId !== "string" || !ASSET.test(source.assetId)) return undefined;
  const drm = Array.isArray(source.drm) ? ONLINE_DRM.filter((name) => (source.drm as unknown[]).includes(name)) : [];
  return {
    version: 1,
    kind: source.kind,
    provider: source.provider,
    assetId: source.assetId,
    sourceId: source.sourceId,
    ...(drm.length ? { drm } : {}),
  };
}
