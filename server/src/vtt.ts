// After a conversion restart the video starts at zero, so the subtitles have to shift by the same amount.
const CUE = /(\d{2,}:\d{2}:\d{2}\.\d{3}|\d{2}:\d{2}\.\d{3}) --> (\d{2,}:\d{2}:\d{2}\.\d{3}|\d{2}:\d{2}\.\d{3})/;
const cueSeconds = (value: string) => { const parts = value.split(":").map(Number); return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1]; };
const toMillis = (value: number) => Math.round(value * 1000) / 1000;
const cueStamp = (value: number) => { const total = Math.max(0, value); return `${String(Math.floor(total / 3600)).padStart(2, "0")}:${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}:${(total % 60).toFixed(3).padStart(6, "0")}`; };

// Blocks are found by their blank lines, which a file saved on Windows spells "\r\n\r\n".
export function transformVtt(text: string, transform: { offset?: number; delay?: number; sync?: number; stretch?: number } = {}) {
  const { offset = 0, delay = 0, sync = 0, stretch = 1 } = transform;
  const corrected = sync !== 0 || stretch !== 1;
  return text.replace(/\r\n?/g, "\n").split(/\n\n+/).map((block) => {
    const match = block.match(CUE); if (!match) return block;
    if (!corrected) {
      // Offset and delay alone are written exactly as before the automatic timing existed.
      const shift = offset - delay;
      const end = cueSeconds(match[2]) - shift; if (end <= 0) return "";
      return block.replace(CUE, `${cueStamp(cueSeconds(match[1]) - shift)} --> ${cueStamp(end)}`);
    }
    // Judged on the milliseconds that are written, so no cue comes out with an end at its start.
    const end = toMillis(cueSeconds(match[2]) * stretch + sync + delay - offset); if (end <= 0) return "";
    const start = Math.max(0, toMillis(cueSeconds(match[1]) * stretch + sync + delay - offset)); if (end <= start) return "";
    return block.replace(CUE, `${cueStamp(start)} --> ${cueStamp(end)}`);
  }).filter(Boolean).join("\n\n");
}

/** Whether [transformVtt] moves this timing line: the measurement reads only the cues it serves. */
export function servedTimingLine(line: string): boolean {
  return CUE.test(line);
}

export function shiftVtt(text: string, offset: number) {
  return transformVtt(text, { offset });
}

/** A sidecar is read while FFmpeg is still writing it, so the last block can be half a cue. */
export function completeVttBlocks(text: string) {
  const blocks = text.split(/\n\n+/);
  const last = blocks.at(-1);
  if (last !== undefined && last.trim() && !text.endsWith("\n\n")) blocks.pop();
  return blocks.join("\n\n");
}

/** How far into the film the cues written so far reach. */
export function vttBlockCoverage(block: string) {
  const match = block.match(CUE);
  return match ? cueSeconds(match[2]) : -Infinity;
}

export function vttCoverage(text: string) {
  let furthest = -Infinity;
  for (const block of text.split(/\n\n+/)) furthest = Math.max(furthest, vttBlockCoverage(block));
  return furthest;
}
