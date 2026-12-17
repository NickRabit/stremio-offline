export { bingeGroupLanguages, guessLanguages, leavesLanguageBlank, titleLanguage } from "@stremio-offline/source-selection";

export const LANGUAGE_LABEL: Record<string, string> = {
  cs: "CZ", sk: "SK", en: "EN", de: "DE", pl: "PL", hu: "HU", fr: "FR", es: "ES", it: "IT",
  ru: "RU", uk: "UA", ja: "JP", ko: "KR", zh: "CN", pt: "PT", nl: "NL", da: "DK", sv: "SE",
  no: "NO", fi: "FI", ro: "RO", bg: "BG", hr: "HR", sr: "RS", el: "GR", tr: "TR", ar: "AR", he: "IL", hi: "IN",
};
export const label = (code?: string) => code ? LANGUAGE_LABEL[code] ?? code.toUpperCase() : "?";

/** ISO 639-2 codes, as subtitle addons and containers send them, to the two letters the account stores. */
const THREE_LETTER: Record<string, string> = {
  cze: "cs", ces: "cs", slo: "sk", slk: "sk", eng: "en", ger: "de", deu: "de", pol: "pl", hun: "hu",
  fre: "fr", fra: "fr", spa: "es", ita: "it", rus: "ru", ukr: "uk", jpn: "ja", kor: "ko", chi: "zh",
  zho: "zh", por: "pt", pob: "pt", dut: "nl", nld: "nl", dan: "da", swe: "sv", nor: "no", fin: "fi",
  rum: "ro", ron: "ro", bul: "bg", hrv: "hr", srp: "sr", gre: "el", ell: "el", tur: "tr", ara: "ar",
  heb: "he", hin: "hi",
};

export function languageCode(value: string | undefined): string {
  const cleaned = (value ?? "").trim().toLowerCase().replace(/[_-].*$/, "");
  return THREE_LETTER[cleaned] ?? cleaned;
}

/** Which subtitles an addon should supply when the viewer has not chosen for themselves.
 *  Addon subtitles are always the whole film, never the forced lines alone, so they belong
 *  to a viewer who cannot follow the dialogue: nothing at all while the audio is the language
 *  they asked for, and otherwise their first language or the account's second one. */
export function pickAddonSubtitle<T extends { lang?: string }>(
  items: T[], preferred: string, spoken?: string, understood?: string, second?: string,
): T | null {
  if (understood && spoken === understood) return null;
  const preferredCode = languageCode(preferred);
  const secondCode = second === "none" ? "" : languageCode(second);
  const find = (language: string) => language ? items.find((item) => languageCode(item.lang) === language) : undefined;
  return find(preferredCode) ?? find(secondCode !== preferredCode ? secondCode : "") ?? null;
}
