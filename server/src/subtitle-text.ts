import { normalizeLanguage } from "./language.js";

/** The code page a subtitle in this language was saved in when it is not Unicode: subtitle
 *  sites and the tools people make them with still write the Windows page of the language. */
const LEGACY_PAGE: Record<string, string> = {
  cs: "windows-1250", sk: "windows-1250", pl: "windows-1250", hu: "windows-1250",
  ro: "windows-1250", hr: "windows-1250", sr: "windows-1250", sl: "windows-1250", bs: "windows-1250",
  ru: "windows-1251", uk: "windows-1251", bg: "windows-1251", be: "windows-1251", mk: "windows-1251",
  el: "windows-1253", tr: "windows-1254", he: "windows-1255", ar: "windows-1256", fa: "windows-1256",
  lt: "windows-1257", lv: "windows-1257", et: "windows-1257", vi: "windows-1258", th: "windows-874",
};

/** A subtitle's text. Unicode is recognised by its byte-order mark or by being valid UTF-8;
 *  anything else is read in the code page of its language, the western one when that is
 *  not known, which keeps every byte a character rather than a replacement mark. */
export function decodeSubtitle(bytes: Uint8Array, language?: string): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    const code = normalizeLanguage(language);
    return new TextDecoder((code && LEGACY_PAGE[code]) ?? "windows-1252").decode(bytes);
  }
}

export const ASS_TYPE = "text/x-ssa; charset=utf-8";

const ASS_SECTION = /^\[(?:script info|v4\+? styles\+?|events)\]\s*$/i;
/** Where the columns lie when `[Events]` names none, in ASS and SSA alike. */
const ASS_COLUMNS = { start: 1, end: 2, text: 9 };

/** Whether a subtitle is ASS or SSA. Its first line says so; its name often does not. */
export function isAss(text: string): boolean {
  for (const [line] of text.matchAll(/[^\r\n]+/g)) {
    const trimmed = line.replace(/^\uFEFF/, "").trim();
    if (trimmed && !trimmed.startsWith(";")) return ASS_SECTION.test(trimmed);
  }
  return false;
}

/** An ASS text as libass reads it: it knows the records by this spelling alone, at the start of
 *  a line, while `assToWebVtt` and many players are more forgiving. */
export const spelledForRenderer = (text: string): string =>
  text.replace(/^[ \t]*(format|style|dialogue):/gim, (_whole, word: string) => `${word[0]!.toUpperCase()}${word.slice(1).toLowerCase()}:`);

export const assMillis = (value: string | undefined): number | undefined => {
  const match = /^\s*(\d+):(\d{1,2}):(\d{1,2})(?:[.:,](\d{1,3}))?\s*$/.exec(value ?? "");
  if (!match) return undefined;
  return ((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000 + Number((match[4] ?? "").padEnd(3, "0"));
};

const vttStamp = (millis: number): string => {
  const pad = (value: number, width = 2) => String(value).padStart(width, "0");
  return `${pad(Math.floor(millis / 3_600_000))}:${pad(Math.floor(millis / 60_000) % 60)}:${pad(Math.floor(millis / 1000) % 60)}.${pad(millis % 1000, 3)}`;
};

/** What a viewer reads of an event: no override blocks, no drawings, no blank lines, which
 *  would end the cue. */
const assText = (raw: string): string => {
  let drawing = false;
  let text = "";
  let from = 0;
  while (from < raw.length) {
    const open = raw.indexOf("{", from);
    const close = open < 0 ? -1 : raw.indexOf("}", open);
    if (!drawing) text += raw.slice(from, close < 0 ? raw.length : open);
    if (close < 0) break;
    for (const [, scale] of raw.slice(open, close).matchAll(/\\p(\d+)/g)) drawing = Number(scale) > 0;
    from = close + 1;
  }
  return text.replace(/\\h/g, " ").split(/\\[Nn]/).map((line) => line.trim()).filter(Boolean).join("\n");
};

/** Only what WebVTT would misread: TV apps installed earlier show entities as they are. */
const vttText = (text: string): string =>
  text.replace(/&(?=#?\w+;)/g, "&amp;").replace(/</g, "&lt;").replaceAll("-->", "--&gt;");

/** The `[Events]` of an ASS or SSA file as WebVTT, in the order they are shown. Signs are often
 *  drawn as several identical layers, which read as one line. */
export function assToWebVtt(text: string): string {
  const cues: Array<{ start: number; end: number; text: string }> = [];
  const seen = new Set<string>();
  let events = false;
  let columns = ASS_COLUMNS;
  for (const [whole] of text.matchAll(/[^\r\n]+/g)) {
    const line = whole.trimStart();
    if (line.startsWith("[")) { events = /^\[events\]/i.test(line); continue; }
    if (!events) continue;
    const format = /^format:(.*)$/i.exec(line);
    if (format) {
      const names = format[1]!.split(",").map((name) => name.trim().toLowerCase());
      const found = { start: names.indexOf("start"), end: names.indexOf("end"), text: names.length - 1 };
      if (found.start >= 0 && found.end >= 0) columns = found;
      continue;
    }
    const dialogue = /^dialogue:(.*)$/i.exec(line);
    if (!dialogue) continue;
    const fields = dialogue[1]!.split(",");
    const start = assMillis(fields[columns.start]);
    const end = assMillis(fields[columns.end]);
    const shown = assText(fields.slice(columns.text).join(","));
    if (start === undefined || end === undefined || end <= start || !shown) continue;
    const key = `${start} ${end} ${shown}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cues.push({ start, end, text: shown });
  }
  cues.sort((a, b) => a.start - b.start);
  return `WEBVTT\n\n${cues.map((cue) => `${vttStamp(cue.start)} --> ${vttStamp(cue.end)}\n${vttText(cue.text)}\n`).join("\n")}`;
}

/** A subtitle as WebVTT. In an SRT the commas in the timings become points and the cue
 *  numbers go. */
export function toWebVtt(text: string): string {
  if (text.trimStart().startsWith("WEBVTT")) return text;
  if (isAss(text)) return assToWebVtt(text);
  return `WEBVTT\n\n${text.replace(/^﻿/, "").replace(/\r/g, "").replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2").replace(/^\d+\n(?=\d{2}:\d{2}:\d{2}[.,]\d{3} -->)/gm, "")}`;
}

export const subtitleVtt = (bytes: Uint8Array, language?: string): string => toWebVtt(decodeSubtitle(bytes, language));
