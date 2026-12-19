import { AppError } from "./errors.js";

export const REMOTE_QUALITY_TIERS = [1080, 720, 480] as const;
export type RemoteQualityTier = typeof REMOTE_QUALITY_TIERS[number];
export type RemoteQualitySetting = "none" | RemoteQualityTier;

export const isRemoteQualityTier = (value: unknown): value is RemoteQualityTier =>
  value === 1080 || value === 720 || value === 480;

export const isRemoteQualitySetting = (value: unknown): value is RemoteQualitySetting =>
  value === "none" || isRemoteQualityTier(value);

export const remoteQualityInvalid = (): AppError =>
  new AppError("Not a valid quality limit.", "err.remoteQualityInvalid", 400);
