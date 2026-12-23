import assert from "node:assert/strict";
import test from "node:test";
import { decodeSubtitle, isAss, subtitleVtt } from "./subtitle-text.js";

const czech = "Příliš žluťoučký kůň úpěl ďábelské ódy";
/** The bytes a Czech subtitle saved on Windows actually holds. */
const cp1250 = Buffer.from([...czech].map((char) => ({
  ř: 0xf8, í: 0xed, š: 0x9a, ž: 0x9e, ť: 0x9d, č: 0xe8, ý: 0xfd, ů: 0xf9, ň: 0xf2, ú: 0xfa, ě: 0xec, ď: 0xef, á: 0xe1, é: 0xe9, ó: 0xf3, P: 0x50,
} as Record<string, number>)[char] ?? char.charCodeAt(0)));

test("a UTF-8 subtitle is read as it is, whatever language it claims", () => {
  assert.equal(decodeSubtitle(Buffer.from(czech, "utf8"), "cs"), czech);
  assert.equal(decodeSubtitle(Buffer.from(`﻿${czech}`, "utf8"), "en"), czech);
});

test("a subtitle that is not UTF-8 is read in its language's Windows code page", () => {
  assert.equal(decodeSubtitle(cp1250, "cs"), czech);
  assert.equal(decodeSubtitle(cp1250, "cze"), czech);
  assert.equal(decodeSubtitle(Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), "ru"), "Привет");
  // No language to go by: the western page, which at least keeps every byte a character.
  assert.equal(decodeSubtitle(Buffer.from([0x63, 0x61, 0x66, 0xe9]), undefined), "café");
});

test("a UTF-16 subtitle is read by its byte-order mark", () => {
  const text = "1\n00:00:01,000 --> 00:00:02,000\nŽluť\n";
  assert.equal(decodeSubtitle(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")])), text);
  const be = Buffer.from(text, "utf16le").swap16();
  assert.equal(decodeSubtitle(Buffer.concat([Buffer.from([0xfe, 0xff]), be])), text);
});

test("an SRT becomes WebVTT and a WebVTT stays as it is", () => {
  const srt = Buffer.concat([Buffer.from("1\r\n00:00:01,000 --> 00:00:02,000\r\n"), cp1250, Buffer.from("\r\n")]);
  assert.equal(subtitleVtt(srt, "cs"), `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${czech}\n`);
  assert.equal(subtitleVtt(Buffer.from("WEBVTT\n\n00:01.000 --> 00:02.000\nhi\n")), "WEBVTT\n\n00:01.000 --> 00:02.000\nhi\n");
});

const STYLES = "[Script Info]\nScriptType: v4.00+\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize\nStyle: Default,Arial,48\n\n";
const EVENTS = "[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n";
const line = (start: string, end: string, text: string) => `Dialogue: 0,${start},${end},Default,,0,0,0,,${text}\n`;
const vtt = (text: string) => subtitleVtt(Buffer.from(text, "utf8"));

test("an ASS file becomes WebVTT in the order it is shown", () => {
  const text = STYLES + EVENTS
    + line("0:00:05.50", "0:00:07.00", "second, with a comma")
    + line("0:00:01.00", "0:00:02.25", "first")
    + line("1:02:03.04", "1:02:04.00", "last");
  const expected = "WEBVTT\n\n00:00:01.000 --> 00:00:02.250\nfirst\n\n00:00:05.500 --> 00:00:07.000\nsecond, with a comma\n\n01:02:03.040 --> 01:02:04.000\nlast\n";
  assert.equal(vtt(text), expected);
  assert.equal(vtt(text.replace(/\n/g, "\r\n")), expected);
  assert.equal(vtt(`﻿; written by hand\n\n${text}`), expected);
});

test("the Format line decides the columns, and an SSA v4 file reads the same", () => {
  assert.equal(vtt("[Events]\nFormat: End, Start, Text\nDialogue: 0:00:02.00,0:00:01.00,a, b\n"), "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\na, b\n");
  assert.equal(
    vtt("[Script Info]\nScriptType: v4.00\n[V4 Styles]\nFormat: Name\n[Events]\nFormat: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: Marked=0,0:00:01.00,0:00:02.00,Default,,0000,0000,0000,,old\n"),
    "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nold\n",
  );
  assert.equal(vtt(`[Script Info]\n[Events]\n${line("0:00:01.00", "0:00:02.00", "no format")}`), "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nno format\n");
});

test("override blocks, drawings and comments do not reach the viewer", () => {
  const shown = (text: string) => vtt(STYLES + EVENTS + line("0:00:01.00", "0:00:02.00", text)).split("\n").slice(3).join("\n").trimEnd();
  assert.equal(shown("{\\an8\\pos(10,20)}up {\\i1}there{\\i0}"), "up there");
  assert.equal(shown("one\\Ntwo\\nthree\\hfour"), "one\ntwo\nthree four");
  // A blank line inside a cue would end it and turn the rest into a cue of its own.
  assert.equal(shown("one\\N\\N{\\i1}\\Ntwo"), "one\ntwo");
  assert.equal(shown("{\\p1}m 0 0 l 100 0 100 100{\\p0}label"), "label");
  assert.equal(shown("{\\pos(1,1)\\p2}m 0 0 l 1 1"), "");
  assert.equal(shown("{\\pbo10\\pos(1,1)}kept"), "kept");
  assert.equal(shown("a brace { that never closes"), "a brace { that never closes");
  assert.equal(shown("{\\i1}a{\\p1}m 0 0{\\p0}b { c"), "ab { c");
  assert.equal(vtt(`${STYLES}${EVENTS}Comment: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,note\n`), "WEBVTT\n\n");
});

test("a line of braces that never close is read in one pass", () => {
  const started = performance.now();
  vtt(EVENTS + line("0:00:01.00", "0:00:02.00", "{".repeat(1_000_000)));
  assert.ok(performance.now() - started < 2_000);
});

test("indented sections and lines are read, as libass reads them", () => {
  assert.equal(vtt("  [Events]\n  Format: Start, End, Text\n\tDialogue: 0:00:01.00,0:00:02.00,Hello\n"), "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n");
});

test("only what WebVTT would misread is escaped", () => {
  const shown = (text: string) => vtt(EVENTS + line("0:00:01.00", "0:00:02.00", text)).split("\n")[3];
  assert.equal(shown("Tom & Jerry > all"), "Tom & Jerry > all");
  assert.equal(shown("I <3 you --> &lt; &#39;"), "I &lt;3 you --&gt; &amp;lt; &amp;#39;");
});

test("layers of one sign read as one line, and a line without a length is no cue", () => {
  const sign = line("0:00:01.00", "0:00:02.00", "{\\bord4}SIGN");
  assert.equal(vtt(EVENTS + sign + sign.replace("bord4", "bord0") + line("0:00:03.00", "0:00:03.00", "never")), "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nSIGN\n");
});

test("an ASS file is read in the encodings an SRT is", () => {
  const text = `${EVENTS}${line("0:00:01.00", "0:00:02.00", "Žluť")}`;
  assert.match(subtitleVtt(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")])), /\nŽluť\n/);
  const windows = Buffer.concat([Buffer.from(EVENTS + "Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,"), cp1250, Buffer.from("\r\n")]);
  assert.match(subtitleVtt(windows, "cs"), new RegExp(`\n${czech}\n`));
});

test("an SRT that only mentions a section stays an SRT", () => {
  const srt = "1\n00:00:01,000 --> 00:00:02,000\n[Script Info]\n";
  assert.equal(isAss(srt), false);
  assert.equal(vtt(srt), "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n[Script Info]\n");
  assert.equal(isAss("[Events in this film]\n"), false);
  assert.equal(isAss(""), false);
});
