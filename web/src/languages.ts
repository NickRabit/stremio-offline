export { bingeGroupLanguages, guessLanguages, leavesLanguageBlank, titleLanguage } from "@stremio-offline/source-selection";

export const LANGUAGE_LABEL: Record<string, string> = {
  cs: "CZ", sk: "SK", en: "EN", de: "DE", pl: "PL", hu: "HU", fr: "FR", es: "ES", it: "IT",
  ru: "RU", uk: "UA", ja: "JP", ko: "KR", zh: "CN", pt: "PT", nl: "NL", da: "DK", sv: "SE",
  no: "NO", fi: "FI", ro: "RO", bg: "BG", hr: "HR", sr: "RS", el: "GR", tr: "TR", ar: "AR", he: "IL", hi: "IN",
};
export const label = (code?: string) => code ? LANGUAGE_LABEL[code] ?? code.toUpperCase() : "?";

/** The server's `ALIASES` (`server/src/language.ts`): containers use ISO 639-1, 639-2/B and 639-2/T
 *  side by side, and addons spell the language out on top of that. The server reads the languages a
 *  client reports with this table, so the client has to match addon subtitles by the same one. */
const ALIASES: Record<string, string[]> = {
  cs: ["cs", "cz", "cze", "ces", "czech", "cesky", "ceski", "cestina", "čeština", "český", "české"],
  sk: ["sk", "slk", "slo", "slovak", "slovensky", "slovenčina", "slovenský"],
  en: ["en", "eng", "english", "anglicky", "angličtina"],
  de: ["de", "ger", "deu", "german", "deutsch", "němčina"],
  pl: ["pl", "pol", "polish", "polski", "polština"],
  hu: ["hu", "hun", "hungarian", "magyar"],
  fr: ["fr", "fre", "fra", "french", "francais", "français"],
  es: ["es", "spa", "spanish", "espanol", "español"],
  it: ["it", "ita", "italian", "italiano"],
  ru: ["ru", "rus", "russian"],
  uk: ["uk", "ukr", "ukrainian"],
  ja: ["ja", "jpn", "japanese"],
  ko: ["ko", "kor", "korean"],
  zh: ["zh", "chi", "zho", "chinese"],
  pt: ["pt", "por", "pob", "portuguese"],
  nl: ["nl", "dut", "nld", "dutch"],
  da: ["da", "dan", "danish"],
  sv: ["sv", "swe", "swedish"],
  no: ["no", "nor", "norwegian"],
  fi: ["fi", "fin", "finnish"],
  ro: ["ro", "rum", "ron", "romanian"],
  bg: ["bg", "bul", "bulgarian"],
  hr: ["hr", "hrv", "croatian"],
  sr: ["sr", "srp", "serbian"],
  el: ["el", "gre", "ell", "greek"],
  tr: ["tr", "tur", "turkish"],
  ar: ["ar", "ara", "arabic"],
  he: ["he", "heb", "hebrew"],
  hi: ["hi", "hin", "hindi"],
};
const LANGUAGE_ALIAS = new Map(Object.entries(ALIASES).flatMap(([code, aliases]) => aliases.map((alias) => [alias, code] as const)));

/** The two-letter code for a language tag or name, `cze`, `cz`, `cs-CZ` and `czech` all `cs`;
 *  anything unknown comes back cleaned but unmapped, and blank stays blank. */
export function languageCode(value: string | undefined): string {
  const cleaned = (value ?? "").trim().toLowerCase().replace(/[_-].*$/, "");
  return LANGUAGE_ALIAS.get(cleaned) ?? cleaned;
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
