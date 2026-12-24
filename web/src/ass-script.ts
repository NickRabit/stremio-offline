/** A letter the bundled font does not draw: outside Latin, Greek, Cyrillic and Hebrew. */
const OTHER_LETTER = /(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Hebrew}\p{Script=Common}\p{Script=Inherited}])\p{L}/u;

/** Whether an ASS track without fonts of its own is better drawn as plain text, by the system's fonts. */
export function needsSystemFonts(track: string): boolean {
  if (/^[ \t]*\[Fonts\]/im.test(track)) return false;
  let events = false;
  let columns = 10;
  for (const [whole] of track.matchAll(/[^\r\n]+/g)) {
    const line = whole.trimStart();
    if (line.startsWith("[")) { events = /^\[events\]/i.test(line); continue; }
    if (!events) continue;
    if (/^format:/i.test(line)) columns = line.split(",").length;
    else if (/^dialogue:/i.test(line)
      && OTHER_LETTER.test(line.split(",").slice(columns - 1).join(",").replace(/\{[^{}]*\}/g, ""))) return true;
  }
  return false;
}

/** Whether these bytes are a WOFF2 font that arrived whole: its header says how long it is. */
export function wholeWoff2(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "wOF2"
    && new DataView(bytes.buffer, bytes.byteOffset).getUint32(8) === bytes.length;
}
