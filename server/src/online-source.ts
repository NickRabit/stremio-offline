import type { OnlineDevice, OnlineDrm, OnlineHdr, OnlineProtocol, OnlineSourceRef, OnlineVariant } from "./types.js";

export const ONLINE_DRM: readonly OnlineDrm[] = ["widevine", "fairplay"];
export const ONLINE_PROTOCOL: Readonly<Record<OnlineDrm, OnlineProtocol>> = { widevine: "dash", fairplay: "hls" };
const PROTECTIONS: Readonly<Record<OnlineDrm, readonly OnlineProtocol[]>> = {
  widevine: ["dash", "hls"],
  fairplay: ["hls", "dash"],
};

export const playableIn = (drm: OnlineDrm, protocol: unknown): protocol is OnlineProtocol => PROTECTIONS[drm].includes(protocol as OnlineProtocol);

const HDR: readonly OnlineHdr[] = ["hdr10", "dolby-vision"];
/** What a player said about its device, without anything it made up. */
export function onlineDeviceOf(value: unknown): OnlineDevice | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const given = value as Record<string, unknown>;
  const hdr = Array.isArray(given.hdr) ? HDR.filter((name) => (given.hdr as unknown[]).includes(name)) : [];
  const device: OnlineDevice = {
    ...(given.secure === true ? { secure: true } : {}), ...(given.hevc === true ? { hevc: true } : {}), ...(hdr.length ? { hdr } : {}),
  };
  return Object.keys(device).length ? device : undefined;
}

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
  const named = Array.isArray(source.drm) ? ONLINE_DRM.filter((name) => (source.drm as unknown[]).includes(name)) : [];
  const variants = Array.isArray(source.variants)
    ? (source.variants as unknown[]).flatMap((value): OnlineVariant[] => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const one = value as Record<string, unknown>;
      const name = one.drm as OnlineDrm;
      const protocol = one.protocol as OnlineProtocol;
      return PROTECTIONS[name]?.includes(protocol) ? [{ drm: name, protocol }] : [];
    }).filter((entry, index, all) => all.findIndex((one) => one.drm === entry.drm && one.protocol === entry.protocol) === index)
    : [];
  // An app that knows no `variants` goes by `drm` alone and asks for the usual format, so only
  // what comes in that one is named there.
  const drm = variants.length ? ONLINE_DRM.filter((name) => variants.some((one) => one.drm === name && one.protocol === ONLINE_PROTOCOL[name])) : named;
  return {
    version: 1,
    kind: source.kind,
    provider: source.provider,
    assetId: source.assetId,
    sourceId: source.sourceId,
    ...(drm.length || variants.length ? { drm } : {}),
    ...(variants.length ? { variants } : {}),
  };
}
