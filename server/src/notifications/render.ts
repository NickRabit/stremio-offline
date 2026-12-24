import { NOTIFY_STRINGS, type NotifyText } from "./strings.generated.js";
import { ALWAYS_ON_KINDS, type NotificationKind } from "./types.js";

export interface RenderedMessage { title: string; body: string }

const DOWNLOAD_COMPLETED = `download.completed`;
const DOWNLOAD_FAILED = `download.failed`;

const TITLED_KINDS = new Set<NotificationKind>([
  "episode.released",
  "episode.downloaded",
  DOWNLOAD_COMPLETED,
  DOWNLOAD_FAILED,
  "follow.attention",
]);

const NOTIFY_KEY: Partial<Record<NotificationKind, string>> = {
  "episode.released": "notify.episodeReleased",
  "episode.downloaded": "notify.episodeDownloaded",
  [DOWNLOAD_COMPLETED]: "notify.downloadCompleted",
  [DOWNLOAD_FAILED]: "notify.downloadFailed",
  "follow.attention": "notify.followAttention",
};

const SIGN_IN_ALERT_KEYS = new Map<NotificationKind, string>([
  ["security.signInBan", "notify.signInBan"],
  ["security.signInBurst", "notify.signInBurst"],
  ["security.newAdminAddress", "notify.newAdminAddress"],
]);

const SECURITY_CHANGES = new Set([
  "adminCreated", "adminPromoted", "adminDemoted", "adminDisabled", "adminEnabled", "adminDeleted",
  "twoFactorSelfOff", "twoFactorAdminOff", "twoFactorRequirementOff",
  "appAdded", "appRemoved", "recoveryCodes", "passwordChanged", "passwordReset", "recoverySignIn",
  "destinationRemoved", "topicRegenerated", "channelChanged",
  "envReset", "desktopRecovery",
]);

export function cleanTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  const chars = Array.from(cleaned);
  return chars.length > 120 ? `${chars.slice(0, 119).join("")}…` : cleaned;
}

export function itemTitle(kind: NotificationKind, subject: Record<string, unknown>): string | undefined {
  if (kind === "episode.released" || kind === "follow.attention") {
    const name = cleanTitle(subject.name);
    if (!name) return undefined;
    const { season, episode } = subject;
    return Number.isInteger(season) && Number.isInteger(episode)
      ? `${name} S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`
      : name;
  }
  if (kind === "episode.downloaded" || kind === DOWNLOAD_COMPLETED || kind === DOWNLOAD_FAILED) {
    return cleanTitle(subject.title);
  }
  return undefined;
}

const pluralForm = (text: Exclude<NotifyText, string>, language: string, count: number): string => {
  const category = new Intl.PluralRules(language).select(count);
  return (text as Record<string, string | undefined>)[category] ?? text.other;
};

const localizedText = (key: string, language: string): NotifyText => {
  const effectiveLanguage = NOTIFY_STRINGS[language] ? language : "en";
  const entry = NOTIFY_STRINGS[effectiveLanguage]?.[key] ?? NOTIFY_STRINGS.en?.[key];
  if (entry === undefined) throw new Error(`Missing notification string ${key}`);
  return entry;
};

const translate = (
  key: string,
  values: Record<string, string | number>,
  language: string,
  count?: number,
): string => {
  const effectiveLanguage = NOTIFY_STRINGS[language] ? language : "en";
  const entry = localizedText(key, language);
  const text = typeof entry === "string"
    ? entry
    : pluralForm(entry, effectiveLanguage, count ?? 0);
  return text.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    Object.hasOwn(values, name) ? String(values[name]) : placeholder);
};

export function uiText(key: string, language: string): string {
  const entry = localizedText(key, language);
  return typeof entry === "string" ? entry : entry.other;
}

export function textFor(
  key: string,
  language: string,
  values: Record<string, string | number> = {},
): string {
  return translate(key, values, language);
}

export function renderMessage(
  kind: NotificationKind,
  subjects: readonly Record<string, unknown>[],
  detail: "titles" | "plain",
  language: string,
): RenderedMessage {
  const title = "Stremio Offline";
  const signInKey = SIGN_IN_ALERT_KEYS.get(kind);
  if (signInKey) {
    const count = subjects.length;
    return { title, body: translate(signInKey, { count }, language, count) };
  }
  if (ALWAYS_ON_KINDS.has(kind)) {
    const change = subjects[0]?.change;
    const single = subjects.length === 1 && typeof change === "string" && SECURITY_CHANGES.has(change);
    const summary = single
      ? translate(`notify.security.${change}`, {}, language)
      : translate("notify.security.many", { count: subjects.length }, language, subjects.length);
    return { title, body: `${summary} ${translate("notify.security.advice", {}, language)}` };
  }
  if (TITLED_KINDS.has(kind)) {
    const key = NOTIFY_KEY[kind]!;
    const count = subjects.length;
    const plain = () => translate(`${key}.plain`, { count }, language, count);
    if (detail === "plain") return { title, body: plain() };

    const titles = subjects.flatMap((subject) => {
      const value = itemTitle(kind, subject);
      return value === undefined ? [] : [value];
    });
    if (titles.length === 0) return { title, body: plain() };
    if (count === 1) return { title, body: translate(`${key}.one`, { title: titles[0]! }, language) };

    let list = titles.slice(0, 5).join(", ");
    if (count > 5) {
      const more = count - 5;
      list += ` ${translate("notify.andMore", { count: more }, language, more)}`;
    }
    return { title, body: translate(`${key}.many`, { count, list }, language, count) };
  }

  if (kind === "queue.finished") {
    const completed = subjects.reduce((sum, subject) =>
      sum + (Number.isInteger(subject.completed) ? subject.completed as number : 0), 0);
    const failed = subjects.reduce((sum, subject) =>
      sum + (Number.isInteger(subject.failed) ? subject.failed as number : 0), 0);
    return { title, body: translate("notify.queueFinished", { completed, failed }, language) };
  }
  if (kind === "backup.failed") return { title, body: translate("notify.backupFailed", {}, language) };
  const key = kind === "queue.halted" ? "notify.queueHalted" : "notify.queueResumed";
  return { title, body: translate(key, {}, language) };
}
