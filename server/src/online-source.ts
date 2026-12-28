import type { OnlineSourceRef } from "./types.js";

const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

export function onlineSourceOf(stream: { onlineSource?: unknown } | undefined): OnlineSourceRef | undefined {
  const value = stream?.onlineSource;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const source = value as Record<string, unknown>;
  if (source.version !== 1 || (source.kind !== "online-clear" && source.kind !== "online-drm")) return undefined;
  if (typeof source.provider !== "string" || !IDENTIFIER.test(source.provider)) return undefined;
  if (typeof source.sourceId !== "string" || !IDENTIFIER.test(source.sourceId)) return undefined;
  if (typeof source.assetId !== "string" || !ASSET.test(source.assetId)) return undefined;
  return {
    version: 1,
    kind: source.kind,
    provider: source.provider,
    assetId: source.assetId,
    sourceId: source.sourceId,
  };
}
